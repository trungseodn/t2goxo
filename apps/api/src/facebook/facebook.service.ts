import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { PrismaService } from '../prisma/prisma.service';
import { TelegramService } from '../telegram/telegram.service';
import { ZTTeamAIService } from '../ai/ai.service';
import { ZTTeamStoryTestService } from '../story-test/story-test.service';
import { firstValueFrom } from 'rxjs';
import { Prisma } from '@prisma/client';

@Injectable()
export class ZTTeamFacebookService {
  private readonly logger = new Logger(ZTTeamFacebookService.name);
  private lastBrandingWorkerPingAt: Date | null = null;
  private lastBrandingWorkerName: string | null = null;

  ztteam_recordBrandingWorkerHeartbeat(workerName?: string) {
    this.lastBrandingWorkerPingAt = new Date();
    if (workerName) this.lastBrandingWorkerName = workerName;
    return { success: true, timestamp: this.lastBrandingWorkerPingAt };
  }

  private readonly API_VERSION = 'v25.0';

  constructor(
    private readonly httpService: HttpService,
    private readonly prisma: PrismaService,
    private readonly telegramService: TelegramService,
    private readonly aiService: ZTTeamAIService,
    private readonly storyTestService: ZTTeamStoryTestService,
  ) { }

  private async ztteam_isAdmin(userId?: string): Promise<boolean> {
    if (!userId) return false;
    const caller = await this.prisma.ztteam_users.findUnique({
      where: { id: userId },
      select: { role: true }
    });
    return caller?.role === 'ADMIN';
  }

  async ztteam_exchangeLongLivedToken(shortToken: string, userId: string) {
    /** In a real scenario, appId and appSecret should come from DB or .env */
    const appId = process.env.FB_APP_ID || '';
    const appSecret = process.env.FB_APP_SECRET || '';

    try {
      const response = await firstValueFrom(
        this.httpService.get(`https://graph.facebook.com/${this.API_VERSION}/oauth/access_token`, {
          params: {
            grant_type: 'fb_exchange_token',
            client_id: appId,
            client_secret: appSecret,
            fb_exchange_token: shortToken,
          }
        })
      );

      const longLivedToken = response.data.access_token;

      /** Get FB user id */
      const meResponse = await firstValueFrom(
        this.httpService.get(`https://graph.facebook.com/${this.API_VERSION}/me`, {
          params: { access_token: longLivedToken }
        })
      );

      const fbUserId = meResponse.data.id;
      const fbName = meResponse.data.name;

      /** Kiểm tra nếu tài khoản FB này đã được kết nối bởi một user khác */
      const existingOtherUser = await this.prisma.ztteam_fb_accounts.findFirst({
        where: { fb_user_id: fbUserId, owner_user_id: { not: userId } }
      });
      if (existingOtherUser) {
        /** Kiểm tra xem tài khoản FB cũ này có còn Fanpage nào đang tồn tại không */
        const activePagesCount = await this.prisma.ztteam_pages.count({
          where: { fb_account_id: existingOtherUser.id }
        });
        if (activePagesCount > 0) {
          throw new BadRequestException('Tài khoản Facebook này đã được kết nối bởi người quản trị khác. Vui lòng sử dụng tài khoản Facebook của riêng bạn!');
        } else {
          /** Nếu tài khoản FB cũ đã bị xóa hết Page ➔ Tự động chuyển quyền sở hữu sang userId hiện tại */
          await this.prisma.ztteam_fb_accounts.update({
            where: { id: existingOtherUser.id },
            data: { owner_user_id: userId, user_token_encrypted: longLivedToken, name: fbName }
          });
        }
      }

      /** Upsert FB account in DB */
      let fbAccount = await this.prisma.ztteam_fb_accounts.findFirst({
        where: { fb_user_id: fbUserId, owner_user_id: userId }
      });

      if (fbAccount) {
        fbAccount = await this.prisma.ztteam_fb_accounts.update({
          where: { id: fbAccount.id },
          data: { user_token_encrypted: longLivedToken, name: fbName }
        });
      } else {
        fbAccount = await this.prisma.ztteam_fb_accounts.create({
          data: {
            fb_user_id: fbUserId,
            name: fbName,
            user_token_encrypted: longLivedToken,
            owner_user_id: userId,
          }
        });
      }

      return fbAccount;
    } catch (error) {
      this.logger.error('Error exchanging Facebook token', error);
      throw error;
    }
  }

  async ztteam_fetchPages(fbAccountId: string, userId: string) {
    const isAdmin = await this.ztteam_isAdmin(userId);
    const fbAccount = await this.prisma.ztteam_fb_accounts.findFirst({
      where: {
        ...(isAdmin ? {} : { owner_user_id: userId }),
        OR: [
          { id: fbAccountId },
          { fb_user_id: fbAccountId },
        ],
      },
    });

    if (!fbAccount) {
      throw new BadRequestException('Không tìm thấy tài khoản Facebook hoặc bạn không có quyền!');
    }

    try {
      /** GET /me/accounts with user long lived token gives page access tokens that do not expire */
      const response = await firstValueFrom(
        this.httpService.get(`https://graph.facebook.com/${this.API_VERSION}/me/accounts`, {
          params: {
            access_token: fbAccount.user_token_encrypted,
            fields: 'id,name,picture.type(large),category,followers_count,fan_count,access_token',
            limit: 100
          }
        })
      );
      let pages = Array.isArray(response.data?.data) ? [...response.data.data] : [];

      /**
       * ZTTeam: Fallback nạp Fanpage New Page Experience / Meta Business Suite
       * Khi GET /me/accounts trả về thiếu trang mà người dùng đã cấp quyền,
       * ta quét danh sách target_ids từ Facebook debug_token và truy vấn trực tiếp /{page_id}.
       */
      try {
        const appId = process.env.FB_APP_ID || '';
        const appSecret = process.env.FB_APP_SECRET || '';
        if (appId && appSecret) {
          const debugRes = await firstValueFrom(
            this.httpService.get(`https://graph.facebook.com/debug_token`, {
              params: {
                input_token: fbAccount.user_token_encrypted,
                access_token: `${appId}|${appSecret}`,
              }
            })
          );
          const granularScopes = debugRes.data?.data?.granular_scopes || [];
          const targetIdsSet = new Set<string>();
          for (const gs of granularScopes) {
            if (Array.isArray(gs.target_ids)) {
              for (const tid of gs.target_ids) {
                targetIdsSet.add(tid);
              }
            }
          }

          const existingIds = new Set(pages.map((p: any) => p.id));
          for (const targetId of targetIdsSet) {
            if (!existingIds.has(targetId)) {
              try {
                const singlePageRes = await firstValueFrom(
                  this.httpService.get(`https://graph.facebook.com/${this.API_VERSION}/${targetId}`, {
                    params: {
                      access_token: fbAccount.user_token_encrypted,
                      fields: 'id,name,picture.type(large),category,followers_count,fan_count,access_token',
                    }
                  })
                );
                if (singlePageRes.data && singlePageRes.data.access_token) {
                  pages.push(singlePageRes.data);
                  existingIds.add(targetId);
                  this.logger.log(`ZTTeam: Đã nạp thành công Fanpage New Page Experience: ${singlePageRes.data.name} (${targetId})`);
                }
              } catch (singleErr: any) {
                this.logger.warn(`Không thể nạp Fanpage targetId ${targetId}: ${singleErr.response?.data?.error?.message || singleErr.message}`);
              }
            }
          }
        }
      } catch (debugErr: any) {
        this.logger.warn(`Lỗi khi quét target_ids từ debug_token: ${debugErr.message}`);
      }

      /**
       * CHỈ update các trường lấy từ Facebook API (name, avatar, category, token, follower_count).
       * KHÔNG BAO GIỜ ghi đè: default_reel_template_id, auto_create_enabled, schedule_*,
       * ai_tone, ai_caption_length, ai_custom_prompt, voice_speed, tags, sources, v.v.
       */
      for (const page of pages) {
        const pageData: any = {
          name: page.name,
          category: page.category || null,
          page_token_encrypted: page.access_token,
          token_status: 'active',
        };
        
        if (page.id) {
          pageData.avatar = `https://graph.facebook.com/${page.id}/picture?type=large`;
        }

        const fCount1 = Number(page.followers_count) || 0;
        const fCount2 = Number(page.fan_count) || 0;
        let newCount = Math.max(fCount1, fCount2);

        if (newCount === 0 && page.id) {
          const directToken = page.access_token || fbAccount?.user_token_encrypted;
          if (directToken) {
            try {
              const directPageRes = await firstValueFrom(
                this.httpService.get(`https://graph.facebook.com/${this.API_VERSION}/${page.id}`, {
                  params: { fields: 'followers_count,fan_count', access_token: directToken }
                })
              );
              if (directPageRes.data) {
                const df1 = Number(directPageRes.data.followers_count) || 0;
                const df2 = Number(directPageRes.data.fan_count) || 0;
                newCount = Math.max(df1, df2);
              }
            } catch (e: any) {
              /** Bỏ qua nếu fallback lỗi */
            }
          }
        }
        pageData.follower_count = newCount;

        const existingPage = await this.prisma.ztteam_pages.findFirst({
          where: {
            fb_page_id: page.id,
          },
          include: {
            fb_account: true
          }
        });

        if (existingPage) {
          /** Nếu Fanpage đã tồn tại và thuộc về tài khoản FB này thì update token */
          if (existingPage.fb_account_id === fbAccount.id) {
            await this.prisma.ztteam_pages.update({
              where: { id: existingPage.id },
              data: pageData,
            });
          } 
          /** Nếu Fanpage thuộc về tài khoản FB khác nhưng CÙNG 1 người dùng Web -> Chuyển giao quyền sở hữu (Nick cũ bị lỗi) */
          else if (existingPage.fb_account?.owner_user_id === fbAccount.owner_user_id) {
            await this.prisma.ztteam_pages.update({
              where: { id: existingPage.id },
              data: {
                ...pageData,
                fb_account_id: fbAccount.id,
              },
            });
            this.logger.log(`Transferred page ${page.name} to new FB account ${fbAccount.name} for user ${fbAccount.owner_user_id}`);
          }
          /** Nếu thuộc về User khác hoàn toàn, ta bỏ qua không tạo mới để tránh trùng lặp. */
        } else {
          await this.prisma.ztteam_pages.create({
            data: {
              ...pageData,
              fb_page_id: page.id,
              fb_account_id: fbAccount.id,
            },
          });
        }
      }

      return this.ztteam_getConnectedPages(fbAccount.owner_user_id);
    } catch (error) {
      this.logger.error('Error fetching Facebook pages', error);
      throw error;
    }
  }

  /**
   * ZTTeam: Kết nối Token Doanh nghiệp (Meta Business System User Token)
   * Tự động nhận diện Business ID, Business Name, App ID, App Name, System User Name
   * và đồng bộ danh sách Fanpage với quyền vĩnh viễn (Never Expire).
   */
  async ztteam_connectBMToken(token: string, userId: string) {
    if (!token || typeof token !== 'string') {
      throw new BadRequestException('Vui lòng cung cấp mã Token Meta Business hợp lệ');
    }
    const cleanToken = token.trim();

    try {
      /** 1. Gọi debug_token để kiểm tra App ID, Type, Expiry */
      let appId = '';
      let accountType = 'SYSTEM_USER';
      let tokenExpiry = 'NEVER';

      try {
        const debugRes = await firstValueFrom(
          this.httpService.get(`https://graph.facebook.com/${this.API_VERSION}/debug_token`, {
            params: { input_token: cleanToken, access_token: cleanToken }
          })
        );
        const d = debugRes.data?.data;
        if (d) {
          appId = d.app_id ? String(d.app_id) : '';
          accountType = d.type === 'SYSTEM_USER' ? 'SYSTEM_USER' : 'PERSONAL';
          tokenExpiry = d.expires_at === 0 ? 'NEVER' : new Date(d.expires_at * 1000).toISOString();
        }
      } catch (dbgErr: any) {
        this.logger.warn(`debug_token warning: ${dbgErr.message}`);
      }

      /** 2. Gọi GET /me để lấy System User ID và Tên */
      const meRes = await firstValueFrom(
        this.httpService.get(`https://graph.facebook.com/${this.API_VERSION}/me`, {
          params: { access_token: cleanToken }
        })
      );
      const fbUserId = String(meRes.data.id);
      const fbUserName = meRes.data.name || 'System User';

      /** 3. Gọi GET /me/accounts để lấy danh sách Fanpage và thông tin Business */
      const accountsRes = await firstValueFrom(
        this.httpService.get(`https://graph.facebook.com/${this.API_VERSION}/me/accounts`, {
          params: {
            access_token: cleanToken,
            fields: 'id,name,picture.type(large),category,followers_count,fan_count,access_token,business,tasks',
            limit: 100
          }
        })
      );
      const pages = Array.isArray(accountsRes.data?.data) ? accountsRes.data.data : [];

      let businessId: string | null = null;
      let businessName: string | null = null;

      for (const p of pages) {
        if (p.business && p.business.id) {
          businessId = String(p.business.id);
          businessName = p.business.name || 'Doanh Nghiệp Meta';
          break;
        }
      }

      /** 4. Tìm tên Meta App nếu có businessId và appId */
      let appName = 'Meta App';
      if (businessId && appId) {
        try {
          const ownedAppsRes = await firstValueFrom(
            this.httpService.get(`https://graph.facebook.com/${this.API_VERSION}/${businessId}/owned_apps`, {
              params: { access_token: cleanToken }
            })
          );
          const ownedApps = ownedAppsRes.data?.data || [];
          const foundApp = ownedApps.find((a: any) => String(a.id) === String(appId));
          if (foundApp && foundApp.name) {
            appName = foundApp.name;
          }
        } catch (appErr: any) {
          this.logger.warn(`Lỗi lấy owned_apps: ${appErr.message}`);
        }
      }

      /** 5. Lưu hoặc cập nhật vào ztteam_fb_accounts */
      let fbAccount = await this.prisma.ztteam_fb_accounts.findFirst({
        where: {
          owner_user_id: userId,
          fb_user_id: fbUserId,
          ...(appId ? { app_id: appId } : {})
        }
      });

      const accountData: any = {
        name: fbUserName,
        account_type: accountType,
        business_id: businessId,
        business_name: businessName,
        app_id: appId,
        app_name: appName,
        token_expiry: tokenExpiry,
        user_token_encrypted: cleanToken,
        status: 'active'
      };

      if (fbAccount) {
        fbAccount = await this.prisma.ztteam_fb_accounts.update({
          where: { id: fbAccount.id },
          data: accountData
        });
      } else {
        fbAccount = await this.prisma.ztteam_fb_accounts.create({
          data: {
            ...accountData,
            fb_user_id: fbUserId,
            owner_user_id: userId
          }
        });
      }

      /** 6. Đồng bộ các Fanpage được cấp quyền cho System User */
      for (const page of pages) {
        const pageData: any = {
          name: page.name,
          category: page.category || null,
          page_token_encrypted: page.access_token || cleanToken,
          token_status: 'active',
          avatar: page.id ? `https://graph.facebook.com/${page.id}/picture?type=large` : null,
          follower_count: Math.max(Number(page.followers_count) || 0, Number(page.fan_count) || 0)
        };

        const existingPage = await this.prisma.ztteam_pages.findFirst({
          where: { fb_page_id: page.id },
          include: { fb_account: true }
        });

        if (existingPage) {
          if (existingPage.fb_account_id === fbAccount.id) {
            await this.prisma.ztteam_pages.update({
              where: { id: existingPage.id },
              data: pageData
            });
          } else if (existingPage.fb_account?.owner_user_id === userId) {
            await this.prisma.ztteam_pages.update({
              where: { id: existingPage.id },
              data: { ...pageData, fb_account_id: fbAccount.id }
            });
          }
        } else {
          await this.prisma.ztteam_pages.create({
            data: {
              ...pageData,
              fb_page_id: page.id,
              fb_account_id: fbAccount.id
            }
          });
        }
      }

      return {
        success: true,
        message: `Đã kết nối thành công Doanh Nghiệp "${businessName || 'Meta BM'}" (App: ${appName}) với ${pages.length} Fanpage!`,
        business: {
          id: businessId,
          name: businessName,
          appId,
          appName,
          systemUserName: fbUserName,
          systemUserId: fbUserId,
          tokenExpiry,
          pagesCount: pages.length
        }
      };
    } catch (error: any) {
      this.logger.error('Error connecting BM Token', error.response?.data || error);
      throw new BadRequestException(error.response?.data?.error?.message || error.message || 'Lỗi kết nối Meta Business Token');
    }
  }

  /**
   * ZTTeam: Lấy danh sách Doanh Nghiệp (BM) kèm cấu trúc tài sản (Apps, System Users, Pages)
   */
  async ztteam_getBusinessesWithAssets(userId: string) {
    const isAdmin = await this.ztteam_isAdmin(userId);
    const fbAccounts = await this.prisma.ztteam_fb_accounts.findMany({
      where: isAdmin ? {} : { owner_user_id: userId },
      include: {
        pages: {
          select: {
            id: true,
            fb_page_id: true,
            name: true,
            avatar: true,
            branding_avatar_url: true,
            category: true,
            follower_count: true,
            is_active: true,
            token_status: true,
            last_checked: true
          },
          orderBy: { name: 'asc' }
        }
      },
      orderBy: { created_at: 'desc' }
    });

    return fbAccounts.map(acc => ({
      id: acc.id,
      fbUserId: acc.fb_user_id,
      accountType: acc.business_id ? (acc.account_type || 'SYSTEM_USER') : 'PERSONAL',
      businessId: acc.business_id,
      businessName: acc.business_name || (acc.business_id ? 'Doanh Nghiệp BM' : 'Tài Khoản Cá Nhân'),
      appId: acc.app_id,
      appName: acc.app_name || (acc.business_id ? 'Meta App' : 'Facebook Login'),
      tokenExpiry: acc.business_id ? (acc.token_expiry || 'NEVER') : 'STANDARD',
      status: acc.status,
      pagesCount: acc.pages.length,
      pages: acc.pages.map(p => ({
        id: p.fb_page_id,
        internalId: p.id,
        name: p.name,
        avatar: (p as any).branding_avatar_url || p.avatar,
        category: p.category,
        followersCount: p.follower_count,
        isActive: p.is_active,
        status: p.token_status,
        lastChecked: p.last_checked
      }))
    }));
  }

  private ztteam_getVnNowContext() {
    const ztteam_now = new Date();
    const ztteam_vnFormatter = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Ho_Chi_Minh',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      hour12: false,
    });
    const ztteam_parts = ztteam_vnFormatter.formatToParts(ztteam_now);
    const ztteam_vnH = parseInt(ztteam_parts.find(p => p.type === 'hour')?.value || '0', 10);
    const ztteam_vnM = parseInt(ztteam_parts.find(p => p.type === 'minute')?.value || '0', 10);
    const ztteam_vnYear = parseInt(ztteam_parts.find(p => p.type === 'year')?.value || '2026', 10);
    const ztteam_vnMonth = parseInt(ztteam_parts.find(p => p.type === 'month')?.value || '1', 10) - 1;
    const ztteam_vnDay = parseInt(ztteam_parts.find(p => p.type === 'day')?.value || '1', 10);
    return {
      ztteam_now,
      ztteam_vnYear,
      ztteam_vnMonth,
      ztteam_vnDay,
      ztteam_currentMinutes: ztteam_vnH * 60 + ztteam_vnM,
    };
  }

  private ztteam_buildPageTimes(
    page: any,
    data: {
      lastPublishedReel?: { updated_at: Date; wp_post_title?: string | null; ai_caption?: string | null } | null;
      lastPublishedImage?: { posted_at: Date | null; wp_post_title?: string | null; ai_caption?: string | null } | null;
      nextReelTitle?: string | null;
      templateName?: string | null;
      vnCtx: {
        ztteam_now: Date;
        ztteam_vnYear: number;
        ztteam_vnMonth: number;
        ztteam_vnDay: number;
        ztteam_currentMinutes: number;
      };
    }
  ) {
    const lastRenderTime = page.last_auto_scan_at ? page.last_auto_scan_at : null;
    let nextRenderTime = null;
    if (page.auto_create_enabled) {
      if (lastRenderTime) {
        nextRenderTime = new Date(new Date(lastRenderTime).getTime() + page.auto_scan_interval_hours * 3600000);
      } else {
        nextRenderTime = data.vnCtx.ztteam_now;
      }
    }

    const { lastPublishedReel, lastPublishedImage, vnCtx } = data;
    let lastPublishTime = lastPublishedReel ? lastPublishedReel.updated_at : null;
    let lastPostTitle = lastPublishedReel?.wp_post_title || lastPublishedReel?.ai_caption || null;
    if (lastPublishedImage?.posted_at && (!lastPublishTime || new Date(lastPublishedImage.posted_at) > new Date(lastPublishTime))) {
      lastPublishTime = lastPublishedImage.posted_at;
      lastPostTitle = lastPublishedImage.wp_post_title || lastPublishedImage.ai_caption || null;
    }

    let nextPublishTime = null;

    if (page.auto_publish_enabled === false) {
      nextPublishTime = null;
    } else if (page.schedule_mode === 'immediate') {
      if (lastPublishTime) {
        const candidate = new Date(new Date(lastPublishTime).getTime() + page.schedule_immediate_gap_minutes * 60000);
        nextPublishTime = candidate.getTime() > vnCtx.ztteam_now.getTime() ? candidate : vnCtx.ztteam_now;
      } else {
        nextPublishTime = vnCtx.ztteam_now;
      }
    } else if (page.schedule_mode === 'fixed' && page.schedule_fixed_times.length > 0) {
      const ztteam_sortedTimes = [...page.schedule_fixed_times].sort();
      let ztteam_foundTime: Date | null = null;

      /** ZTTeam: Tìm khung giờ tiếp theo còn lại trong ngày hôm nay */
      for (const t of ztteam_sortedTimes) {
        const [h, m] = t.split(':').map(Number);
        const tMinutes = h * 60 + m;
        if (tMinutes > vnCtx.ztteam_currentMinutes) {
          ztteam_foundTime = new Date(Date.UTC(vnCtx.ztteam_vnYear, vnCtx.ztteam_vnMonth, vnCtx.ztteam_vnDay, h - 7, m, 0, 0));
          break;
        }
      }

      /** ZTTeam: Nếu tất cả khung giờ hôm nay đã qua, lấy khung giờ đầu tiên của ngày mai */
      if (!ztteam_foundTime && ztteam_sortedTimes.length > 0) {
        const [h, m] = ztteam_sortedTimes[0].split(':').map(Number);
        ztteam_foundTime = new Date(Date.UTC(vnCtx.ztteam_vnYear, vnCtx.ztteam_vnMonth, vnCtx.ztteam_vnDay + 1, h - 7, m, 0, 0));
      }

      nextPublishTime = ztteam_foundTime;
    }

    return {
      lastRenderTime,
      nextRenderTime,
      lastPublishTime,
      lastPostTitle,
      nextPublishTime,
      nextVideoTitle: data.nextReelTitle ?? null,
      templateName: data.templateName ?? null,
    };
  }

  private async ztteam_computePageTimesAndNextVideo(page: any) {
    const [lastPublishedReel, lastPublishedImage, nextReelToPublish, tpl] = await Promise.all([
      this.prisma.ztteam_reels.findFirst({
        where: { page_id: page.id, status: 'POSTED' },
        orderBy: { updated_at: 'desc' },
        select: { updated_at: true, wp_post_title: true, ai_caption: true },
      }),
      this.prisma.ztteam_images.findFirst({
        where: { page_id: page.id, is_posted: true },
        orderBy: { posted_at: 'desc' },
        select: { posted_at: true, wp_post_title: true, ai_caption: true },
      }),
      this.prisma.ztteam_reels.findFirst({
        where: { page_id: page.id, status: 'COMPLETED', is_posted: false },
        orderBy: { created_at: 'asc' },
        select: { wp_post_title: true },
      }),
      page.default_reel_template_id
        ? this.prisma.ztteam_templates.findUnique({
            where: { id: page.default_reel_template_id },
            select: { name: true },
          })
        : Promise.resolve(null),
    ]);

    return this.ztteam_buildPageTimes(page, {
      lastPublishedReel,
      lastPublishedImage,
      nextReelTitle: nextReelToPublish ? (nextReelToPublish.wp_post_title || 'Video AI') : null,
      templateName: tpl ? tpl.name : null,
      vnCtx: this.ztteam_getVnNowContext(),
    });
  }

  async ztteam_getConnectedPages(userId: string) {
    const isAdmin = await this.ztteam_isAdmin(userId);
    const fbAccounts = await this.prisma.ztteam_fb_accounts.findMany({
      where: isAdmin ? {} : { owner_user_id: userId },
      select: { id: true }
    });

    if (fbAccounts.length === 0) return [];

    const accountIds = fbAccounts.map(a => a.id);

    /** ZTTeam: Nạp danh mục website WordPress + danh sách Fanpage song song */
    const [targetSites, pages] = await Promise.all([
      this.prisma.ztteam_target_sites.findMany({
        where: isAdmin ? {} : { owner_user_id: userId },
        select: { id: true, wp_url: true }
      }),
      this.prisma.ztteam_pages.findMany({
        where: { fb_account_id: { in: accountIds } },
        include: {
          fb_account: {
            select: {
              id: true,
              business_id: true,
              business_name: true,
              account_type: true,
              app_id: true,
              app_name: true,
              token_expiry: true,
              owner_user_id: true,
            }
          },
          sources: {
            where: { is_active: true },
            select: { target_site_id: true, is_active: true }
          },
        },
        orderBy: { name: 'asc' }
      })
    ]);

    if (pages.length === 0) return [];

    const targetSiteMap = new Map<string, string>();
    for (const site of targetSites) {
      targetSiteMap.set(site.id, site.wp_url);
    }

    const pageIds = pages.map(p => p.id);
    const templateIds = Array.from(new Set(pages.map(p => p.default_reel_template_id).filter(Boolean) as string[]));

    /** Batch queries thay cho N+1 queries (~1200 queries -> 7 queries) */
    const [
      pendingImageGroups,
      pendingReelGroups,
      templates,
      lastReelsRaw,
      lastImagesRaw,
      nextReelsRaw,
      recentFailedPosts,
    ] = await Promise.all([
      this.prisma.ztteam_images.groupBy({
        by: ['page_id'],
        where: { page_id: { in: pageIds }, is_posted: false, status: { in: ['QUEUED', 'RENDERING', 'COMPLETED'] } },
        _count: { _all: true },
      }),
      this.prisma.ztteam_reels.groupBy({
        by: ['page_id'],
        where: { page_id: { in: pageIds }, is_posted: false, status: { in: ['QUEUED', 'RENDERING', 'COMPLETED'] } },
        _count: { _all: true },
      }),
      templateIds.length > 0
        ? this.prisma.ztteam_templates.findMany({
            where: { id: { in: templateIds } },
            select: { id: true, name: true },
          })
        : Promise.resolve([]),
      this.prisma.$queryRaw<Array<{ page_id: string; updated_at: Date; wp_post_title: string | null; ai_caption: string | null }>>`
        SELECT DISTINCT ON (page_id) page_id, updated_at, wp_post_title, ai_caption
        FROM ztteam_reels
        WHERE page_id IN (${Prisma.join(pageIds)}) AND status = 'POSTED'
        ORDER BY page_id, updated_at DESC
      `.catch(() => []),
      this.prisma.$queryRaw<Array<{ page_id: string; posted_at: Date | null; wp_post_title: string | null; ai_caption: string | null }>>`
        SELECT DISTINCT ON (page_id) page_id, posted_at, wp_post_title, ai_caption
        FROM ztteam_images
        WHERE page_id IN (${Prisma.join(pageIds)}) AND is_posted = true
        ORDER BY page_id, posted_at DESC NULLS LAST
      `.catch(() => []),
      this.prisma.$queryRaw<Array<{ page_id: string; wp_post_title: string | null }>>`
        SELECT DISTINCT ON (page_id) page_id, wp_post_title
        FROM ztteam_reels
        WHERE page_id IN (${Prisma.join(pageIds)}) AND status = 'COMPLETED' AND is_posted = false
        ORDER BY page_id, created_at ASC
      `.catch(() => []),
      this.prisma.ztteam_images.findMany({
        where: {
          page_id: { in: pageIds },
          status: 'FAILED',
          error_log: { contains: '4854002' },
          updated_at: { gte: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000) }
        },
        select: { page_id: true, updated_at: true },
        orderBy: { updated_at: 'desc' }
      }).catch(() => []),
    ]);

    const pendingImageMap = new Map<string, number>();
    for (const g of pendingImageGroups) {
      if (g.page_id) pendingImageMap.set(g.page_id, g._count._all);
    }
    const pendingReelMap = new Map<string, number>();
    for (const g of pendingReelGroups) {
      if (g.page_id) pendingReelMap.set(g.page_id, g._count._all);
    }
    const templateMap = new Map<string, string>();
    for (const t of templates) {
      templateMap.set(t.id, t.name);
    }
    const lastReelMap = new Map<string, { updated_at: Date; wp_post_title: string | null; ai_caption: string | null }>();
    for (const r of lastReelsRaw) {
      lastReelMap.set(r.page_id, r);
    }
    const lastImageMap = new Map<string, { posted_at: Date | null; wp_post_title: string | null; ai_caption: string | null }>();
    for (const img of lastImagesRaw) {
      if (img.page_id) lastImageMap.set(img.page_id, img);
    }
    const nextReelMap = new Map<string, string>();
    for (const nr of nextReelsRaw) {
      nextReelMap.set(nr.page_id, nr.wp_post_title || 'Video AI');
    }

    /**
     * ZTTeam: Nhận diện các Fanpage thực sự đang bị Facebook yêu cầu xác minh danh tính (Subcode 4854002).
     * Chỉ tính là bị chặn nếu chưa có bài viết nào đăng thành công sau thời điểm lỗi.
     */
    const checkpointPageIds = new Set<string>();
    try {
      const latestFailMap = new Map<string, Date>();
      for (const post of recentFailedPosts) {
        if (post.page_id && !latestFailMap.has(post.page_id)) {
          latestFailMap.set(post.page_id, post.updated_at);
        }
      }

      const checkpointCandidates = pages.filter(p => p.token_status === 'checkpoint_required' || latestFailMap.has(p.id));
      if (checkpointCandidates.length > 0) {
        const candIds = checkpointCandidates.map(p => p.id);
        const [latestImgPosts, latestReelPosts] = await Promise.all([
          this.prisma.$queryRaw<Array<{ page_id: string; posted_at: Date | null }>>`
            SELECT DISTINCT ON (page_id) page_id, posted_at
            FROM ztteam_images
            WHERE page_id IN (${Prisma.join(candIds)}) AND status = 'POSTED'
            ORDER BY page_id, posted_at DESC NULLS LAST
          `.catch(() => []),
          this.prisma.$queryRaw<Array<{ page_id: string; posted_at: Date | null }>>`
            SELECT DISTINCT ON (page_id) page_id, posted_at
            FROM ztteam_reels
            WHERE page_id IN (${Prisma.join(candIds)}) AND status = 'POSTED'
            ORDER BY page_id, posted_at DESC NULLS LAST
          `.catch(() => []),
        ]);

        const latestImgPostedMap = new Map<string, Date | null>();
        for (const r of latestImgPosts) if (r.page_id) latestImgPostedMap.set(r.page_id, r.posted_at);
        const latestReelPostedMap = new Map<string, Date | null>();
        for (const r of latestReelPosts) latestReelPostedMap.set(r.page_id, r.posted_at);

        const resolvedPageIds: string[] = [];
        for (const p of checkpointCandidates) {
          const failTime = latestFailMap.get(p.id);
          const imgPostedAt = latestImgPostedMap.get(p.id);
          const reelPostedAt = latestReelPostedMap.get(p.id);
          const hasImgSuccess = latestImgPostedMap.has(p.id) && (!failTime || (imgPostedAt && new Date(imgPostedAt) > failTime));
          const hasReelSuccess = latestReelPostedMap.has(p.id) && (!failTime || (reelPostedAt && new Date(reelPostedAt) > failTime));

          if (hasImgSuccess || hasReelSuccess) {
            if (p.token_status === 'checkpoint_required') {
              p.token_status = 'active';
              resolvedPageIds.push(p.id);
            }
          } else {
            checkpointPageIds.add(p.id);
          }
        }

        if (resolvedPageIds.length > 0) {
          await this.prisma.ztteam_pages.updateMany({
            where: { id: { in: resolvedPageIds } },
            data: { token_status: 'active' }
          }).catch(() => {});
        }
      }
    } catch (e: any) {
      /** Bỏ qua lỗi phụ */
    }

    const vnCtx = this.ztteam_getVnNowContext();

    return pages.map(p => {
      const times = this.ztteam_buildPageTimes(p, {
        lastPublishedReel: lastReelMap.get(p.id) || null,
        lastPublishedImage: lastImageMap.get(p.id) || null,
        nextReelTitle: nextReelMap.get(p.id) || null,
        templateName: p.default_reel_template_id ? (templateMap.get(p.default_reel_template_id) || null) : null,
        vnCtx,
      });

      const pendingImagesCount = pendingImageMap.get(p.id) || 0;
      const pendingReelsCount = pendingReelMap.get(p.id) || 0;

      const activeSources = (p.sources || []).filter(s => s.is_active);
      const sourceWebs = activeSources.map(s => {
        const fullUrl = targetSiteMap.get(s.target_site_id) || '';
        try {
          return new URL(fullUrl).hostname.replace(/^www\./, '');
        } catch {
          return fullUrl.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
        }
      }).filter(Boolean);

      return {
        id: p.fb_page_id,
        internalId: p.id,
        name: p.name,
        category: p.category,
        brandingAvatarUrl: (p as any).branding_avatar_url || null,
        brandingCoverUrl: (p as any).branding_cover_url || null,
        brandingStatus: (p as any).branding_status || 'NONE',
        brandingType: (p as any).branding_type || 'both',
        brandingTheme: (p as any).branding_theme || 'history_story',
        brandingAvatarPrompt: (p as any).branding_custom_avatar_prompt || (p as any).branding_avatar_prompt || null,
        brandingCoverPrompt: (p as any).branding_custom_cover_prompt || (p as any).branding_cover_prompt || null,
        brandingError: (p as any).branding_error || null,
        hasCustomAvatar: !!(p as any).branding_avatar_url,
        hasCustomCover: !!(p as any).branding_cover_url,
        followersCount: p.follower_count,
        avatar: (p as any).branding_avatar_url || p.avatar,
        accountType: p.fb_account.business_id ? (p.fb_account.account_type || 'SYSTEM_USER') : 'PERSONAL',
        businessId: p.fb_account.business_id,
        businessName: p.fb_account.business_name || (p.fb_account.business_id ? 'Doanh Nghiệp BM' : 'Tài Khoản Cá Nhân'),
        appId: p.fb_account.app_id,
        appName: p.fb_account.app_name || (p.fb_account.business_id ? 'Meta App' : 'Facebook Login'),
        tokenExpiry: p.fb_account.business_id ? (p.fb_account.token_expiry || 'NEVER') : 'STANDARD',
        status: p.token_status,
        isActive: p.is_active,
        tags: p.tags,
        postFormat: p.post_format,
        scheduleMode: p.schedule_mode,
        autoPublishEnabled: p.auto_publish_enabled,
        autoCreateEnabled: p.auto_create_enabled,
        addLinkToCaption: p.add_link_to_caption,
        addLinkToComment: p.add_link_to_comment,
        nextPublishTime: times.nextPublishTime,
        nextRenderTime: times.nextRenderTime,
        scheduleFixedTimes: p.schedule_fixed_times,
        scheduleImmediateGapMinutes: p.schedule_immediate_gap_minutes,
        autoScanIntervalHours: p.auto_scan_interval_hours,
        defaultReelTemplateId: p.default_reel_template_id,
        defaultReelTemplateName: times.templateName,
        nextVideoTitle: times.nextVideoTitle,
        sourcesCount: activeSources.length,
        sourceWebs,
        primarySourceWeb: sourceWebs[0] || null,
        lastPublishTime: times.lastPublishTime,
        lastPostTitle: times.lastPostTitle,
        pendingImagesCount,
        pendingReelsCount,
        totalPendingCount: pendingImagesCount + pendingReelsCount,
        isCheckpointBlocked: checkpointPageIds.has(p.id),
        /** We do not send accessToken back to frontend for security */
      };
    });
  }


  async ztteam_getPageSettings(pageId: string, userId: string) {
    const isAdmin = await this.ztteam_isAdmin(userId);
    const page = await this.prisma.ztteam_pages.findFirst({
      where: {
        OR: [
          { fb_page_id: pageId },
          { id: pageId }
        ]
      },
      include: {
        fb_account: true,
        sources: true,
        youtube_settings: true
      }
    });

    if (!page || (!isAdmin && page.fb_account.owner_user_id !== userId)) {
      throw new Error('Fanpage không tồn tại hoặc bạn không có quyền');
    }

    const times = await this.ztteam_computePageTimesAndNextVideo(page);

    let isCheckpointBlocked = page.token_status === 'checkpoint_required';
    try {
      const recentFailed = await this.prisma.ztteam_images.findFirst({
        where: {
          page_id: page.id,
          status: 'FAILED',
          error_log: { contains: '4854002' },
          updated_at: { gte: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000) }
        },
        select: { id: true, updated_at: true },
        orderBy: { updated_at: 'desc' }
      });

      if (isCheckpointBlocked || recentFailed) {
        const failTime = recentFailed?.updated_at;
        const [hasLaterSuccessImage, hasLaterSuccessReel] = await Promise.all([
          this.prisma.ztteam_images.findFirst({
            where: {
              page_id: page.id,
              status: 'POSTED',
              ...(failTime ? { posted_at: { gt: failTime } } : {})
            },
            select: { id: true }
          }),
          this.prisma.ztteam_reels.findFirst({
            where: {
              page_id: page.id,
              status: 'POSTED',
              ...(failTime ? { posted_at: { gt: failTime } } : {})
            },
            select: { id: true }
          })
        ]);

        if (hasLaterSuccessImage || hasLaterSuccessReel) {
          isCheckpointBlocked = false;
          if (page.token_status === 'checkpoint_required') {
            page.token_status = 'active';
            await this.prisma.ztteam_pages.update({
              where: { id: page.id },
              data: { token_status: 'active' }
            }).catch(() => {});
          }
        } else {
          isCheckpointBlocked = true;
        }
      }
    } catch (e: any) {
      /** Bỏ qua lỗi phụ */
    }

    return {
      id: page.id,
      fb_page_id: page.fb_page_id,
      name: page.name,
      avatar: page.avatar,
      isCheckpointBlocked,
      tags: page.tags,
      cover_url: (page as any).cover_url || null,
      branding: {
        avatarUrl: (page as any).branding_avatar_url || page.avatar || null,
        avatarPrompt: (page as any).branding_avatar_prompt || null,
        coverUrl: (page as any).branding_cover_url || (page as any).cover_url || null,
        coverPrompt: (page as any).branding_cover_prompt || null,
      },
      post_format: page.post_format,
      video_engine: (page as any).video_engine || 'hook_image',
      default_bgm: (page as any).default_bgm || null,
      auto_publish_enabled: page.auto_publish_enabled,
      add_link_to_caption: page.add_link_to_caption,
      add_link_to_comment: page.add_link_to_comment,
      link_mode: (page as any).link_mode || 'delayed_2step',
      link_view_threshold: (page as any).link_view_threshold !== undefined ? (page as any).link_view_threshold : 1000,
      link_target_position: (page as any).link_target_position || 'comment',
      link_fallback_hours: (page as any).link_fallback_hours !== undefined ? (page as any).link_fallback_hours : 24,
      link_fallback_action: (page as any).link_fallback_action || 'inject',
      schedule_mode: page.schedule_mode,
      schedule_fixed_times: page.schedule_fixed_times,
      schedule_immediate_gap_minutes: page.schedule_immediate_gap_minutes,
      default_reel_template_id: page.default_reel_template_id,
      default_image_template_id: page.default_image_template_id,
      auto_create_enabled: page.auto_create_enabled,
      auto_scan_interval_hours: page.auto_scan_interval_hours,
      auto_scan_batch_size: page.auto_scan_batch_size,
      auto_queue_limit: page.auto_queue_limit,
      auto_max_post_age_days: page.auto_max_post_age_days,
      ai_tone: page.ai_tone,
      ai_caption_length: page.ai_caption_length,
      ai_custom_prompt: page.ai_custom_prompt,
      voice_speed: page.voice_speed,
      last_render_time: times.lastRenderTime,
      next_render_time: times.nextRenderTime,
      last_publish_time: times.lastPublishTime,
      next_publish_time: times.nextPublishTime,
      next_video_title: times.nextVideoTitle,
      sources: page.sources.map(s => ({
        id: s.id,
        target_site_id: s.target_site_id,
        target_category_id: s.target_category_id,
        target_tags: s.target_tags,
        is_active: s.is_active
      })),
      youtube_settings: page.youtube_settings ? {
        source_id: page.youtube_settings.source_id,
        is_active: page.youtube_settings.is_active,
        add_watermark: page.youtube_settings.add_watermark,
        watermark_text: page.youtube_settings.watermark_text,
        add_frame: page.youtube_settings.add_frame
      } : null
    };
  }

  async ztteam_updatePageSettings(pageId: string, userId: string, config: any) {
    const isAdmin = await this.ztteam_isAdmin(userId);
    const page = await this.prisma.ztteam_pages.findFirst({
      where: {
        OR: [
          { fb_page_id: pageId },
          { id: pageId }
        ]
      },
      include: { fb_account: true }
    });

    if (!page || (!isAdmin && page.fb_account.owner_user_id !== userId)) {
      throw new Error('Fanpage không tồn tại hoặc bạn không có quyền');
    }

    let finalReelTemplateId = config.default_reel_template_id;
    if (config.default_reel_template_id === 'random' || config.default_reel_template_id === 'auto') {
      let dbTemplates = await this.prisma.ztteam_templates.findMany({
        where: { format: 'video', content_type: 'text_story', name: { startsWith: 'Text Story #' } },
        orderBy: { name: 'asc' },
      });
      if (dbTemplates.length === 0) {
        dbTemplates = await this.prisma.ztteam_templates.findMany({
          where: { format: 'video', content_type: 'text_story' },
          orderBy: { created_at: 'asc' },
        });
      }
      if (dbTemplates.length > 0) {
        const lockedPages = await this.prisma.ztteam_pages.findMany({
          where: { default_reel_template_id: { not: null }, id: { not: page.id } },
          select: { default_reel_template_id: true }
        });
        const lockedMap: Record<string, number> = {};
        lockedPages.forEach(p => {
          if (p.default_reel_template_id) {
            lockedMap[p.default_reel_template_id] = (lockedMap[p.default_reel_template_id] || 0) + 1;
          }
        });
        let minCount = Infinity;
        dbTemplates.forEach(t => {
          const c = lockedMap[t.id] || 0;
          if (c < minCount) minCount = c;
        });
        const candidateTemplates = dbTemplates.filter(t => (lockedMap[t.id] || 0) === minCount);
        const randTpl = candidateTemplates[Math.floor(Math.random() * candidateTemplates.length)];
        finalReelTemplateId = randTpl.id;
      }
    }

    /** Update main page fields */
    const updateData: any = {
      tags: config.tags,
      post_format: config.post_format,
      video_engine: config.video_engine || 'hook_image',
      default_bgm: config.default_bgm !== undefined ? config.default_bgm : null,
      auto_publish_enabled: config.auto_publish_enabled !== undefined ? config.auto_publish_enabled : true,
      add_link_to_caption: config.add_link_to_caption !== undefined ? config.add_link_to_caption : false,
      add_link_to_comment: config.add_link_to_comment !== undefined ? config.add_link_to_comment : false,
      link_mode: config.link_mode !== undefined ? config.link_mode : undefined,
      link_view_threshold: config.link_view_threshold !== undefined ? Number(config.link_view_threshold) : undefined,
      link_target_position: config.link_target_position !== undefined ? config.link_target_position : undefined,
      link_fallback_hours: config.link_fallback_hours !== undefined ? Number(config.link_fallback_hours) : undefined,
      link_fallback_action: config.link_fallback_action !== undefined ? config.link_fallback_action : undefined,
      schedule_mode: config.schedule_mode,
      schedule_fixed_times: config.schedule_fixed_times,
      schedule_immediate_gap_minutes: config.schedule_immediate_gap_minutes,
      default_reel_template_id: finalReelTemplateId !== undefined ? finalReelTemplateId : page.default_reel_template_id,
      default_image_template_id: config.default_image_template_id,
      auto_create_enabled: config.auto_create_enabled,
      auto_scan_interval_hours: config.auto_scan_interval_hours,
      auto_scan_batch_size: config.auto_scan_batch_size,
      auto_queue_limit: config.auto_queue_limit,
      auto_max_post_age_days: config.auto_max_post_age_days,
      ai_tone: config.ai_tone,
      ai_caption_length: config.ai_caption_length,
      ai_custom_prompt: config.ai_custom_prompt,
      voice_speed: config.voice_speed,
    };

    /** ZTTeam: Nếu người dùng bật lại tự động đăng, khôi phục token_status về active và xóa cảnh báo lỗi cũ */
    if (config.auto_publish_enabled === true) {
      updateData.token_status = 'active';
      await this.prisma.ztteam_images.updateMany({
        where: { page_id: page.id, status: 'FAILED', error_log: { contains: '4854002' } },
        data: { error_log: '[RESOLVED] Đã xác minh danh tính thành công' }
      }).catch(() => {});
      await this.prisma.ztteam_reels.updateMany({
        where: { page_id: page.id, status: 'FAILED', error_log: { contains: '4854002' } },
        data: { error_log: '[RESOLVED] Đã xác minh danh tính thành công' }
      }).catch(() => {});
    }

    await this.prisma.ztteam_pages.update({
      where: { id: page.id },
      data: updateData
    });

    /** Handle sources */
    if (config.sources && Array.isArray(config.sources)) {
      /** Delete old sources */
      await this.prisma.ztteam_page_sources.deleteMany({
        where: { page_id: page.id }
      });
      /** Add new sources */
      if (config.sources.length > 0) {
        await this.prisma.ztteam_page_sources.createMany({
          data: config.sources.map((s: any) => ({
            page_id: page.id,
            target_site_id: s.target_site_id,
            target_category_id: s.target_category_id !== null && s.target_category_id !== undefined ? String(s.target_category_id) : null,
            target_tags: s.target_tags !== null && s.target_tags !== undefined ? String(s.target_tags) : null,
            is_active: s.is_active !== undefined ? Boolean(s.is_active) : true
          }))
        });
      }
    }

    /** Handle youtube_settings */
    if (config.youtube_settings) {
      await this.prisma.ztteam_page_youtube_settings.deleteMany({
        where: { page_id: page.id }
      });
      if (config.youtube_settings.source_id) {
        await this.prisma.ztteam_page_youtube_settings.create({
          data: {
            page_id: page.id,
            source_id: config.youtube_settings.source_id,
            is_active: config.youtube_settings.is_active !== undefined ? config.youtube_settings.is_active : true,
            add_watermark: config.youtube_settings.add_watermark || false,
            watermark_text: config.youtube_settings.watermark_text || null,
            add_frame: config.youtube_settings.add_frame || false
          }
        });
      }
    }

    return { success: true };
  }

  /**
   * ZTTeam: Gán Nguồn Cào Hàng Loạt cho nhiều Fanpage cùng lúc
   */
  async ztteam_bulkAssignSources(userId: string, data: {
    pageIds: string[];
    targetSiteId: string;
    targetCategoryId?: string | null;
    mode?: 'replace' | 'append';
  }) {
    const { pageIds, targetSiteId, targetCategoryId, mode = 'replace' } = data;
    if (!pageIds || pageIds.length === 0) {
      throw new BadRequestException('Vui lòng chọn ít nhất 1 Fanpage để gán nguồn');
    }
    if (!targetSiteId) {
      throw new BadRequestException('Vui lòng chọn Website WordPress đích');
    }

    /** Kiểm tra quyền sở hữu các Page (chấp nhận cả Database UUID lẫn Facebook Page ID) */
    const isAdmin = await this.ztteam_isAdmin(userId);
    const pages = await this.prisma.ztteam_pages.findMany({
      where: {
        OR: [
          { id: { in: pageIds } },
          { fb_page_id: { in: pageIds } }
        ],
        ...(isAdmin ? {} : { fb_account: { owner_user_id: userId } }),
      }
    });

    if (pages.length === 0) {
      throw new BadRequestException('Không tìm thấy Fanpage hợp lệ');
    }

    let affectedCount = 0;
    for (const page of pages) {
      if (mode === 'replace') {
        await this.prisma.ztteam_page_sources.deleteMany({
          where: { page_id: page.id }
        });
      }

      /** Kiểm tra nếu đã có source này chưa */
      const existing = await this.prisma.ztteam_page_sources.findFirst({
        where: {
          page_id: page.id,
          target_site_id: targetSiteId,
          target_category_id: targetCategoryId ? String(targetCategoryId) : null
        }
      });

      if (!existing) {
        await this.prisma.ztteam_page_sources.create({
          data: {
            page_id: page.id,
            target_site_id: targetSiteId,
            target_category_id: targetCategoryId ? String(targetCategoryId) : null,
            is_active: true
          }
        });
      }
      affectedCount++;
    }

    return {
      success: true,
      count: affectedCount,
      message: `Đã gán nguồn cào thành công cho ${affectedCount} Fanpage!`
    };
  }

  /**
   * ZTTeam: Áp dụng Lịch Đăng & Kiểu Tạo Video Hàng Loạt (Rải lệch 2 phút từng Page)
   */
  async ztteam_bulkApplySchedule(
    userId: string,
    data: {
      pageIds: string[];
      postsPerDay?: number;
      customTimes?: string[];
      postFormat?: 'image' | 'reel' | 'mixed';
      videoEngine?: 'hook_image' | 'text_story' | 'muse';
      defaultBgm?: string;
      autoPublishEnabled?: boolean;
      defaultReelTemplateId?: string | null;
      linkMode?: 'view_threshold' | 'delayed_2step' | 'immediate' | 'none';
      linkViewThreshold?: number;
      linkTargetPosition?: 'comment' | 'caption' | 'both';
      linkFallbackHours?: number;
      linkFallbackAction?: 'inject' | 'skip';
    }
  ) {
    const {
      pageIds,
      postsPerDay = 4,
      customTimes,
      postFormat,
      videoEngine,
      defaultBgm,
      autoPublishEnabled,
      defaultReelTemplateId,
      linkMode,
      linkViewThreshold,
      linkTargetPosition,
      linkFallbackHours,
      linkFallbackAction,
    } = data;

    if (!pageIds || pageIds.length === 0) {
      throw new BadRequestException('Vui lòng chọn ít nhất 1 Fanpage');
    }

    const isAdmin = await this.ztteam_isAdmin(userId);
    const pages = await this.prisma.ztteam_pages.findMany({
      where: {
        OR: [
          { id: { in: pageIds } },
          { fb_page_id: { in: pageIds } }
        ],
        ...(isAdmin ? {} : { fb_account: { owner_user_id: userId } }),
      },
      orderBy: { name: 'asc' }
    });

    if (pages.length === 0) {
      throw new BadRequestException('Không tìm thấy Fanpage hợp lệ');
    }

    /** Xác định danh sách khung giờ vàng gốc theo số lượng bài/ngày */
    let BASE_GOLDEN_TIMES: string[] = [];
    if (customTimes && Array.isArray(customTimes) && customTimes.length > 0) {
      BASE_GOLDEN_TIMES = customTimes;
    } else {
      switch (Number(postsPerDay)) {
        case 2:
          BASE_GOLDEN_TIMES = ['11:30', '20:00'];
          break;
        case 3:
          BASE_GOLDEN_TIMES = ['08:00', '13:00', '19:30'];
          break;
        case 5:
          BASE_GOLDEN_TIMES = ['05:00', '09:30', '13:30', '17:30', '21:00'];
          break;
        case 6:
          BASE_GOLDEN_TIMES = ['05:00', '08:30', '11:30', '14:30', '17:30', '20:30'];
          break;
        case 4:
        default:
          BASE_GOLDEN_TIMES = ['05:00', '09:00', '12:00', '21:00'];
          break;
      }
    }

    /** Hàm cộng dồn số phút vào mốc giờ chuẩn */
    const addMinutesToTime = (baseTime: string, addMins: number): string => {
      const [h, m] = baseTime.split(':').map(Number);
      const total = h * 60 + m + addMins;
      const newH = Math.floor(total / 60) % 24;
      const newM = total % 60;
      return `${String(newH).padStart(2, '0')}:${String(newM).padStart(2, '0')}`;
    };

    const results: any[] = [];
    /** Nạp danh sách template Text Story để phân bổ tự động và khóa cứng cho từng page (ưu tiên kho 50 mẫu đánh số) */
    let dbTextStoryTemplates = await this.prisma.ztteam_templates.findMany({
      where: { format: 'video', content_type: 'text_story', name: { startsWith: 'Text Story #' } },
      orderBy: { name: 'asc' },
    });
    if (dbTextStoryTemplates.length === 0) {
      dbTextStoryTemplates = await this.prisma.ztteam_templates.findMany({
        where: { format: 'video', content_type: 'text_story' },
        orderBy: { created_at: 'asc' },
      });
    }

    for (let i = 0; i < pages.length; i++) {
      const page = pages[i];
      /** Mỗi page lệch nhau đúng 2 phút (Page 0: +0p, Page 1: +2p, Page 2: +4p,...) */
      const offsetMinutes = i * 2;
      const staggeredTimes = BASE_GOLDEN_TIMES.map(t => addMinutesToTime(t, offsetMinutes));

      const updateData: any = {
        schedule_mode: 'fixed',
        schedule_fixed_times: staggeredTimes,
        auto_publish_enabled: autoPublishEnabled !== undefined ? autoPublishEnabled : true
      };

      if (postFormat) {
        updateData.post_format = postFormat;
      }
      if (videoEngine) {
        updateData.video_engine = videoEngine;
      }
      if (defaultBgm !== undefined) {
        updateData.default_bgm = defaultBgm || null;
      }
      if (defaultReelTemplateId !== undefined) {
        if (defaultReelTemplateId === 'random' || !defaultReelTemplateId) {
          // Tự động phân bổ mẫu riêng biệt cho từng Fanpage và KHÓA CỨNG VĨNH VIỄN
          if (dbTextStoryTemplates.length > 0) {
            updateData.default_reel_template_id = dbTextStoryTemplates[i % dbTextStoryTemplates.length].id;
          } else {
            updateData.default_reel_template_id = null;
          }
        } else {
          updateData.default_reel_template_id = defaultReelTemplateId;
        }
      }

      if (linkMode !== undefined) {
        updateData.link_mode = linkMode;
        updateData.add_link_to_caption = linkMode === 'immediate' && (linkTargetPosition === 'caption' || linkTargetPosition === 'both');
        updateData.add_link_to_comment = linkMode === 'immediate' && (linkTargetPosition === 'comment' || linkTargetPosition === 'both');
        if (linkViewThreshold !== undefined) {
          updateData.link_view_threshold = Number(linkViewThreshold);
        }
        if (linkTargetPosition !== undefined) {
          updateData.link_target_position = linkTargetPosition;
        }
        if (linkFallbackHours !== undefined) {
          updateData.link_fallback_hours = Number(linkFallbackHours);
        }
        if (linkFallbackAction !== undefined) {
          updateData.link_fallback_action = linkFallbackAction;
        }
      }

      await this.prisma.ztteam_pages.update({
        where: { id: page.id },
        data: updateData
      });

      results.push({
        pageId: page.id,
        pageName: page.name,
        slotIndex: i + 1,
        offsetMinutes,
        times: staggeredTimes,
        postFormat: updateData.post_format || page.post_format,
        videoEngine: updateData.video_engine || page.video_engine
      });
    }

    return {
      success: true,
      count: pages.length,
      message: `Đã áp dụng cài đặt ${BASE_GOLDEN_TIMES.length} bài/ngày (lệch 2 phút/page) và cấu hình video thành công cho ${pages.length} Fanpage!`,
      details: results
    };
  }


  async ztteam_testPost(pageId: string, userId: string, message: string) {
    const isAdmin = await this.ztteam_isAdmin(userId);
    const page = await this.prisma.ztteam_pages.findFirst({
      where: { fb_page_id: pageId },
      include: { fb_account: true }
    });

    if (!page) {
      throw new Error('Fanpage không tồn tại trong hệ thống');
    }
    if (!isAdmin && page.fb_account.owner_user_id !== userId) {
      throw new Error('Bạn không có quyền thao tác trên Fanpage này');
    }

    try {
      const response = await firstValueFrom(
        this.httpService.post(
          `https://graph.facebook.com/${this.API_VERSION}/${pageId}/feed`,
          { message },
          { params: { access_token: page.page_token_encrypted } }
        )
      );

      await this.prisma.ztteam_pages.update({
        where: { id: page.id },
        data: { token_status: 'active' }
      }).catch(() => {});

      return { success: true, postId: response.data.id };
    } catch (error: any) {
      this.logger.error('Error posting to Facebook', error.response?.data || error);
      throw new Error(error.response?.data?.error?.message || 'Lỗi kết nối đến Facebook API');
    }
  }

  async ztteam_getPageInsights(pageId: string, userId?: string) {
    const page = await this.prisma.ztteam_pages.findFirst({
      where: { OR: [{ id: pageId }, { fb_page_id: pageId }] },
      include: { fb_account: true }
    });

    if (!page) {
      throw new Error('Fanpage không tồn tại');
    }

    const realFbPageId = page.fb_page_id;

    try {
      const metrics = ['page_media_view', 'page_total_media_view_unique', 'page_views_total', 'page_post_engagements', 'page_daily_follows', 'page_fans'];
      const results = [];

      for (const metric of metrics) {
        try {
          const res = await firstValueFrom(
            this.httpService.get(
              `https://graph.facebook.com/${this.API_VERSION}/${realFbPageId}/insights`,
              {
                params: { metric, period: 'day', date_preset: 'last_28d', access_token: page.page_token_encrypted }
              }
            )
          );
          if (res.data?.data?.length > 0) {
            results.push(res.data.data[0]);
          }
        } catch (e: any) {
          this.logger.warn(`Failed metric ${metric}:`, e.response?.data?.error?.message);
        }
      }

      return results;
    } catch (error: any) {
      this.logger.warn('Error fetching Facebook insights, returning empty data.', error.response?.data || error.message);
      /** Fallback: return mock/empty data so frontend doesn't break */
      return [];
    }
  }

  /**
   * ZTTeam: Trích xuất plays chuẩn từ Graph API video_insights (hỗ trợ cả field name lẫn metric id)
   */
  private ztteam_extractVideoInsightsPlays(videoObj: any): number {
    let bluePlays = 0;
    let totalPlays = 0;
    const insightList = videoObj?.video_insights?.data;
    if (Array.isArray(insightList)) {
      for (const m of insightList) {
        const metricName = String(m?.name || '');
        const metricId = String(m?.id || '');
        const val = Number(m?.values?.[0]?.value) || 0;
        if (metricName === 'blue_reels_play_count' || metricId.includes('blue_reels_play_count')) {
          bluePlays = Math.max(bluePlays, val);
        }
        if (metricName === 'fb_reels_total_plays' || metricId.includes('fb_reels_total_plays')) {
          totalPlays = Math.max(totalPlays, val);
        }
      }
    }
    return Math.max(bluePlays, totalPlays);
  }

  /**
   * ZTTeam: Lấy tổng số lượt xem video/reel thực tế từ API Facebook /{pageId}/video_reels & /{pageId}/videos
   */
  async ztteam_getPageVideoViews(pageId: string): Promise<number> {
    const page = await this.prisma.ztteam_pages.findFirst({
      where: { OR: [{ id: pageId }, { fb_page_id: pageId }] },
    });

    if (!page || !page.page_token_encrypted) {
      return 0;
    }

    const viewsById = new Map<string, number>();

    try {
      const reelsRes = await firstValueFrom(
        this.httpService.get(`https://graph.facebook.com/${this.API_VERSION}/${page.fb_page_id}/video_reels`, {
          params: {
            fields: 'id,video_insights.metric(blue_reels_play_count,fb_reels_total_plays){name,values}',
            limit: 100,
            access_token: page.page_token_encrypted,
          },
        })
      );
      for (const r of reelsRes.data?.data || []) {
        if (!r?.id) continue;
        const plays = this.ztteam_extractVideoInsightsPlays(r);
        viewsById.set(r.id, Math.max(viewsById.get(r.id) || 0, plays));
      }
    } catch (e: any) {
      this.logger.warn(`Lỗi lấy video_reels views cho Fanpage ${page.name}: ${e.response?.data?.error?.message || e.message}`);
    }

    try {
      const res = await firstValueFrom(
        this.httpService.get(`https://graph.facebook.com/${this.API_VERSION}/${page.fb_page_id}/videos`, {
          params: {
            fields: 'id,views',
            limit: 100,
            access_token: page.page_token_encrypted,
          },
        })
      );
      for (const v of res.data?.data || []) {
        if (!v?.id) continue;
        const vViews = Number(v.views) || 0;
        viewsById.set(v.id, Math.max(viewsById.get(v.id) || 0, vViews));
      }
    } catch {
      // Field views trên /videos có thể bị Meta deprecated ở một số page/phiên bản API -> bỏ qua im lặng
    }

    let total = 0;
    for (const val of viewsById.values()) {
      total += val;
    }
    return total;
  }

  async ztteam_getTopPosts(pageId: string, userId: string) {
    const page = await this.prisma.ztteam_pages.findFirst({
      where: { OR: [{ id: pageId }, { fb_page_id: pageId }] },
      include: { fb_account: true }
    });

    if (!page) {
      throw new Error('Fanpage không tồn tại');
    }

    /** Kiểm tra quyền: ADMIN được quyền truy cập mọi Fanpage */
    const caller = userId ? await this.prisma.ztteam_users.findUnique({
      where: { id: userId },
      select: { role: true }
    }) : null;
    const isAdmin = caller?.role === 'ADMIN';

    if (!isAdmin && page.fb_account?.owner_user_id !== userId) {
      throw new Error('Fanpage không tồn tại hoặc bạn không có quyền');
    }

    const realFbPageId = page.fb_page_id;

    try {
      let response;
      try {
        response = await firstValueFrom(
          this.httpService.get(
            `https://graph.facebook.com/${this.API_VERSION}/${realFbPageId}/published_posts`,
            {
              params: {
                fields: 'id,message,created_time,full_picture,attachments{media_type,target,type,url},reactions.summary(true),comments.summary(true),shares',
                limit: 50,
                access_token: page.page_token_encrypted
              }
            }
          )
        );
      } catch (fallbackErr: any) {
        this.logger.warn(`Fallback fetching top posts without engagement:`, fallbackErr.response?.data?.error?.message);
        response = await firstValueFrom(
          this.httpService.get(
            `https://graph.facebook.com/${this.API_VERSION}/${realFbPageId}/published_posts`,
            {
              params: {
                fields: 'id,message,created_time,full_picture,attachments{media_type,target,type,url}',
                limit: 50,
                access_token: page.page_token_encrypted
              }
            }
          )
        );
      }

      /** Lấy danh sách video_reels + videos từ Facebook để có lượt xem chuẩn xác */
      const videoViewsMap: Record<string, number> = {};
      try {
        const reelsRes = await firstValueFrom(
          this.httpService.get(`https://graph.facebook.com/${this.API_VERSION}/${realFbPageId}/video_reels`, {
            params: {
              fields: 'id,video_insights.metric(blue_reels_play_count,fb_reels_total_plays){name,values}',
              limit: 25,
              access_token: page.page_token_encrypted
            }
          })
        );
        if (reelsRes.data?.data) {
          for (const r of reelsRes.data.data) {
            if (r.id) {
              videoViewsMap[r.id] = Math.max(videoViewsMap[r.id] || 0, this.ztteam_extractVideoInsightsPlays(r));
            }
          }
        }
      } catch {
        /** Ignore reel insights fetch error */
      }

      try {
        const videoRes = await firstValueFrom(
          this.httpService.get(`https://graph.facebook.com/${this.API_VERSION}/${realFbPageId}/videos`, {
            params: {
              fields: 'id,views',
              limit: 25,
              access_token: page.page_token_encrypted
            }
          })
        );
        if (videoRes.data?.data) {
          for (const v of videoRes.data.data) {
            if (v.id) {
              videoViewsMap[v.id] = Math.max(videoViewsMap[v.id] || 0, Number(v.views) || 0);
            }
          }
        }
      } catch {
        /** Ignore legacy video views fetch error */
      }

      /** Lấy post_clicks song song cho từng bài để xử lý siêu tốc */
      const rawPosts = (response.data?.data || []).slice(0, 25);
      const posts = await Promise.all(rawPosts.map(async (post: any) => {
        let reactionsCount = post.reactions?.summary?.total_count || 0;
        let commentsCount = post.comments?.summary?.total_count || 0;
        let sharesCount = post.shares?.count || 0;

        let clicks = 0;
        let photoViews = 0;
        let mediaViews = 0;
        let mediaViewsUnique = 0;
        let insightsVideoViews = 0;

        try {
          const insightRes = await firstValueFrom(
            this.httpService.get(
              `https://graph.facebook.com/${this.API_VERSION}/${post.id}/insights`,
              {
                params: {
                  metric: 'post_media_view,post_total_media_view_unique,post_video_views,post_clicks,post_clicks_by_type,post_activity_by_action_type',
                  access_token: page.page_token_encrypted
                }
              }
            )
          );
          const data = insightRes.data?.data || [];
          for (const item of data) {
            if (item.name === 'post_clicks') {
              clicks = Math.max(clicks, item.values?.[0]?.value || 0);
            }
            if (item.name === 'post_clicks_by_type') {
              const types = item.values?.[0]?.value || {};
              photoViews = Math.max(photoViews, types['photo view'] || 0);
            }
            if (item.name === 'post_media_view') {
              mediaViews = Math.max(mediaViews, item.values?.[0]?.value || 0);
            }
            if (item.name === 'post_total_media_view_unique') {
              mediaViewsUnique = Math.max(mediaViewsUnique, item.values?.[0]?.value || 0);
            }
            if (item.name === 'post_video_views') {
              insightsVideoViews = Math.max(insightsVideoViews, item.values?.[0]?.value || 0);
            }
            if (item.name === 'post_activity_by_action_type') {
              const types = item.values?.[0]?.value || {};
              if (reactionsCount === 0 && types['like']) reactionsCount = types['like'];
              if (commentsCount === 0 && types['comment']) commentsCount = types['comment'];
              if (sharesCount === 0 && types['share']) sharesCount = types['share'];
            }
          }
        } catch (e: any) {
          /** Ignore insight error */
        }

        /** Lượt xem video/reel chuẩn từ node video: kiểm tra qua target.id của attachments hoặc fallback post.id */
        let videoViews = 0;
        const targetVideoId = post.attachments?.data?.[0]?.target?.id;
        if (targetVideoId && videoViewsMap[targetVideoId] !== undefined) {
          videoViews = videoViewsMap[targetVideoId];
        } else {
          for (const vId in videoViewsMap) {
            if (post.id && post.id.includes(vId)) {
              videoViews = videoViewsMap[vId];
              break;
            }
          }
        }

        const videoUrl = post.attachments?.data?.[0]?.target?.url || post.attachments?.data?.[0]?.url || '';

        /** Tổng tương tác chuẩn Meta DOC: Cảm xúc + Lượt nhấp + Bình luận + Chia sẻ */
        const engagements = reactionsCount + clicks + commentsCount + sharesCount;

        /** Lượt xem (Impressions): Sử dụng post_media_view (nếu có), nếu video thì kết hợp videoViews */
        let views = Math.max(mediaViews, videoViews, insightsVideoViews, photoViews, clicks);

        /** Người xem (Reach): Sử dụng post_total_media_view_unique (nếu có) */
        let reach = mediaViewsUnique > 0 ? mediaViewsUnique : views;

        /** Lượt hiển thị (Impressions): Bằng số views đối với API hiện tại */
        let impressions = views;

        /** Đảm bảo không bao giờ bị 0 nếu bài viết có tương tác */
        if (views === 0 && engagements > 0) views = engagements;
        if (reach === 0 && engagements > 0) reach = engagements;
        if (impressions === 0 && engagements > 0) impressions = engagements;

        return {
          id: post.id,
          message: post.message || '',
          created_time: post.created_time,
          full_picture: post.full_picture || null,
          views: views,
          reach: reach,
          clicks: clicks,
          impressions: impressions,
          reactions: reactionsCount,
          comments: commentsCount,
          shares: sharesCount,
          engagements,
          videoUrl
        };
      }));

      /** Sắp xếp ưu tiên theo lượt xem giảm dần, nếu bằng nhau thì theo tương tác */
      posts.sort((a, b) => (b.views || 0) - (a.views || 0) || (b.engagements || 0) - (a.engagements || 0));

      /** Lấy URL bài gốc để hiển thị trên frontend */
      try {
        const postIdsToSearch = posts.flatMap(p => p.id.includes('_') ? [p.id, p.id.split('_')[1]] : [p.id]);
        
        const [reels, images] = await Promise.all([
          this.prisma.ztteam_reels.findMany({
            where: { fb_post_id: { in: postIdsToSearch }, wp_post_url: { not: null } },
            select: { fb_post_id: true, wp_post_url: true }
          }),
          this.prisma.ztteam_images.findMany({
            where: { fb_post_id: { in: postIdsToSearch }, wp_post_url: { not: null } },
            select: { fb_post_id: true, wp_post_url: true }
          })
        ]);

        const urlMap = new Map<string, string>();
        for (const r of reels) if (r.fb_post_id && r.wp_post_url) urlMap.set(r.fb_post_id, r.wp_post_url);
        for (const i of images) if (i.fb_post_id && i.wp_post_url) urlMap.set(i.fb_post_id, i.wp_post_url);

        for (const p of posts) {
          const shortId = p.id.includes('_') ? p.id.split('_')[1] : p.id;
          p.wp_post_url = urlMap.get(p.id) || urlMap.get(shortId) || null;
        }
      } catch (e: any) {
        this.logger.warn(`Failed to attach wp_post_url: ${e.message}`);
      }

      return posts;
    } catch (error: any) {
      this.logger.warn(`Failed to fetch top posts for page ${pageId}:`, error.response?.data || error.message);
      return [];
    }
  }

  /**
   * Publish a generated Reel to the Fanpage via native 3-step Reels Publishing API (v25.0)
   * Fallback to /{pageId}/videos only on non-auth/non-checkpoint/non-rate-limit upload errors
   */
  async ztteam_publishReel(pageId: string, videoPath: string, description: string) {
    const page = await this.prisma.ztteam_pages.findFirst({
      where: { fb_page_id: pageId }
    });

    if (!page || !page.page_token_encrypted) {
      throw new Error('Fanpage không tồn tại hoặc chưa cấu hình token');
    }

    const fs = require('fs');
    const token = page.page_token_encrypted;

    const shouldSkipFallback = (err: any): boolean => {
      const errObj = err?.response?.data?.error;
      const code = Number(errObj?.code || 0);
      const subcode = Number(errObj?.error_subcode || 0);
      const msg = String(errObj?.message || err?.message || '').toLowerCase();
      if ([190, 200, 10, 368, 4, 17, 32, 613].includes(code)) return true;
      if (subcode === 4854002) return true;
      if (msg.includes('confirm your identity') || msg.includes('checkpoint') || msg.includes('xác nhận danh tính')) return true;
      return false;
    };

    try {
      const stat = fs.statSync(videoPath);
      const fileSize = Number(stat.size || 0);
      if (fileSize <= 0) {
        throw new Error(`File video trống hoặc không hợp lệ: ${videoPath}`);
      }

      // Phase 1: Start Reel upload session
      const startRes = await firstValueFrom(
        this.httpService.post(
          `https://graph.facebook.com/${this.API_VERSION}/${pageId}/video_reels`,
          {
            upload_phase: 'start',
            access_token: token,
          }
        )
      );

      const videoId = startRes.data?.video_id;
      const uploadUrl = startRes.data?.upload_url;
      if (!videoId || !uploadUrl) {
        throw new Error(`Reels API start phase thiếu video_id hoặc upload_url: ${JSON.stringify(startRes.data)}`);
      }

      // Phase 2: Binary upload to rupload.facebook.com (Buffer for <=100MB + Content-Length so rupload header validation passes)
      const binaryPayload = fileSize <= 100 * 1024 * 1024 ? fs.readFileSync(videoPath) : fs.createReadStream(videoPath);
      await firstValueFrom(
        this.httpService.post(
          uploadUrl,
          binaryPayload,
          {
            headers: {
              Authorization: `OAuth ${token}`,
              offset: '0',
              file_size: String(fileSize),
              'Content-Length': String(fileSize),
              'Content-Type': 'application/octet-stream',
            },
            maxBodyLength: Infinity,
            maxContentLength: Infinity,
            timeout: 120000,
          }
        )
      );

      // Phase 3: Finish & Publish as native Reel
      const finishRes = await firstValueFrom(
        this.httpService.post(
          `https://graph.facebook.com/${this.API_VERSION}/${pageId}/video_reels`,
          {
            upload_phase: 'finish',
            video_id: videoId,
            video_state: 'PUBLISHED',
            description,
            access_token: token,
          }
        )
      );

      this.logger.log(`[Reels API 3-Phase] Published native Reel ${videoId} to page ${page.name}`);
      return { ...(finishRes.data || {}), id: videoId };
    } catch (reelsError: any) {
      if (shouldSkipFallback(reelsError)) {
        this.logger.error('Error publishing native reel to Facebook (non-fallback error)', reelsError.response?.data || reelsError.message);
        throw reelsError;
      }

      const reelsErrMsg = reelsError.response?.data?.error?.message || reelsError.message;
      this.logger.warn(`[Reels API 3-Phase] Fallback sang /{pageId}/videos cho page ${page.name}: ${reelsErrMsg}`);

      try {
        const FormData = require('form-data');
        const form = new FormData();
        form.append('access_token', token);
        form.append('description', description);
        form.append('source', fs.createReadStream(videoPath));

        const response = await firstValueFrom(
          this.httpService.post(
            `https://graph.facebook.com/${this.API_VERSION}/${pageId}/videos`,
            form,
            { headers: form.getHeaders(), maxBodyLength: Infinity, maxContentLength: Infinity }
          )
        );

        return response.data;
      } catch (fallbackError: any) {
        this.logger.error('Error publishing reel to Facebook (fallback /videos)', fallbackError.response?.data || fallbackError.message);
        throw fallbackError;
      }
    }
  }

  /**
   * Publish a comment to a Facebook post
   */
  /**
   * Publish a generated Photo to the Fanpage
   */
  async ztteam_publishPhoto(pageId: string, imagePath: string, message: string) {
    const page = await this.prisma.ztteam_pages.findFirst({
      where: { fb_page_id: pageId }
    });

    if (!page || !page.page_token_encrypted) {
      throw new Error('Fanpage không tồn tại hoặc chưa cấu hình token');
    }

    try {
      const FormData = require('form-data');
      const fs = require('fs');
      const form = new FormData();
      form.append('access_token', page.page_token_encrypted);
      form.append('message', message);
      form.append('source', fs.createReadStream(imagePath));

      const response = await firstValueFrom(
        this.httpService.post(
          `https://graph.facebook.com/${this.API_VERSION}/${pageId}/photos`,
          form,
          { headers: form.getHeaders(), maxBodyLength: Infinity }
        )
      );

      return response.data.id || response.data.post_id;
    } catch (error: any) {
      this.logger.error('Error publishing photo to Facebook', error.response?.data || error.message);
      throw error;
    }
  }

  async ztteam_publishComment(pageId: string, postId: string, message: string) {
    const page = await this.prisma.ztteam_pages.findFirst({
      where: { fb_page_id: pageId }
    });

    if (!page || !page.page_token_encrypted) {
      throw new Error('Fanpage không tồn tại hoặc chưa cấu hình token');
    }

    try {
      const response = await firstValueFrom(
        this.httpService.post(
          `https://graph.facebook.com/${this.API_VERSION}/${postId}/comments`,
          { message, access_token: page.page_token_encrypted }
        )
      );
      return response.data;
    } catch (error: any) {
      this.logger.error('Error publishing comment to Facebook', error.response?.data || error.message);
      throw error;
    }
  }

  /**
   * ZTTeam: Cập nhật Caption (description) của video đã xuất bản trên Fanpage
   */
  async ztteam_updateVideoDescription(pageId: string, videoId: string, description: string) {
    const page = await this.prisma.ztteam_pages.findFirst({
      where: {
        OR: [
          { fb_page_id: pageId },
          { id: pageId }
        ]
      }
    });

    if (!page || !page.page_token_encrypted) {
      throw new Error('Fanpage không tồn tại hoặc chưa cấu hình token');
    }

    try {
      const response = await firstValueFrom(
        this.httpService.post(
          `https://graph.facebook.com/${this.API_VERSION}/${videoId}`,
          {
            description,
            access_token: page.page_token_encrypted,
          }
        )
      );
      this.logger.log(`Successfully updated description for video ${videoId}`);
      return response.data;
    } catch (error: any) {
      this.logger.error(`Error updating description for video ${videoId}`, error.response?.data || error.message);
      throw error;
    }
  }

  /**
   * ZTTeam: Lấy lượt xem và thông tin video/reel đơn lẻ từ Graph API (ưu tiên video_insights, tránh lỗi deprecated views)
   */
  async ztteam_getVideoMetrics(pageId: string, videoId: string): Promise<{ views: number; description?: string } | null> {
    const page = await this.prisma.ztteam_pages.findFirst({
      where: {
        OR: [
          { fb_page_id: pageId },
          { id: pageId }
        ]
      }
    });

    if (!page || !page.page_token_encrypted) return null;

    let bestViews = 0;
    let description = '';
    let gotAnyData = false;

    try {
      const response = await firstValueFrom(
        this.httpService.get(
          `https://graph.facebook.com/${this.API_VERSION}/${videoId}`,
          {
            params: {
              fields: 'id,description,video_insights.metric(blue_reels_play_count,fb_reels_total_plays){name,values}',
              access_token: page.page_token_encrypted,
            }
          }
        )
      );
      const data = response.data;
      gotAnyData = true;
      description = data?.description || '';
      bestViews = Math.max(bestViews, this.ztteam_extractVideoInsightsPlays(data));
    } catch (e: any) {
      const errMsg = e.response?.data?.error?.message || e.message || '';
      if (!errMsg.includes('nonexisting field')) {
        this.logger.warn(`Failed to fetch video_insights metrics for ${videoId}: ${errMsg}`);
      } else {
        try {
          const r2 = await firstValueFrom(
            this.httpService.get(
              `https://graph.facebook.com/${this.API_VERSION}/${videoId}`,
              {
                params: {
                  fields: 'id,video_insights.metric(blue_reels_play_count,fb_reels_total_plays){name,values}',
                  access_token: page.page_token_encrypted,
                }
              }
            )
          );
          gotAnyData = true;
          bestViews = Math.max(bestViews, this.ztteam_extractVideoInsightsPlays(r2.data));
        } catch {
          // Photo/Feed post node without video_insights -> bỏ qua im lặng
        }
      }
    }

    // Quietly probe legacy `views` only if needed without letting (#100) nonexisting field fail the call
    if (!gotAnyData || bestViews === 0) {
      try {
        const legacyRes = await firstValueFrom(
          this.httpService.get(
            `https://graph.facebook.com/${this.API_VERSION}/${videoId}`,
            {
              params: {
                fields: 'id,views,description',
                access_token: page.page_token_encrypted,
              }
            }
          )
        );
        const lData = legacyRes.data;
        gotAnyData = true;
        if (!description && lData?.description) description = lData.description;
        bestViews = Math.max(bestViews, Number(lData?.views) || 0);
      } catch {
        // Ignore (#100) nonexisting field (views) on v25.0 Reels or Photo nodes
      }
    }

    if (!gotAnyData) return null;
    return {
      views: bestViews,
      description,
    };
  }

  /**
   * ZTTeam: Batch lấy lượt xem của các Reel & Video gần nhất trên Fanpage (ưu tiên /video_reels)
   */
  async ztteam_getPageRecentVideoMetrics(pageId: string, limit = 50): Promise<Map<string, { views: number; description?: string }>> {
    const page = await this.prisma.ztteam_pages.findFirst({
      where: {
        OR: [
          { fb_page_id: pageId },
          { id: pageId }
        ]
      }
    });

    const resultMap = new Map<string, { views: number; description?: string }>();
    if (!page || !page.page_token_encrypted) return resultMap;

    const mergeMetric = (id: string, views: number, desc?: string) => {
      if (!id) return;
      const existing = resultMap.get(id);
      resultMap.set(id, {
        views: Math.max(existing?.views || 0, views),
        description: existing?.description || desc || '',
      });
    };

    // 1. Primary: /{fb_page_id}/video_reels (hoạt động ổn định với video_insights trên Graph API v25.0)
    try {
      const reelsRes = await firstValueFrom(
        this.httpService.get(
          `https://graph.facebook.com/${this.API_VERSION}/${page.fb_page_id}/video_reels`,
          {
            params: {
              fields: 'id,description,video_insights.metric(blue_reels_play_count,fb_reels_total_plays){name,values}',
              limit,
              access_token: page.page_token_encrypted,
            }
          }
        )
      );
      for (const r of reelsRes.data?.data || []) {
        mergeMetric(r.id, this.ztteam_extractVideoInsightsPlays(r), r.description);
      }
    } catch (e: any) {
      this.logger.warn(`Failed to fetch recent video_reels for page ${page.name}: ${e.response?.data?.error?.message || e.message}`);
    }

    // 2. Secondary (silent merge): /{fb_page_id}/videos (cho các video thường hoặc fallback)
    try {
      const videosRes = await firstValueFrom(
        this.httpService.get(
          `https://graph.facebook.com/${this.API_VERSION}/${page.fb_page_id}/videos`,
          {
            params: {
              fields: 'id,description,video_insights.metric(blue_reels_play_count,fb_reels_total_plays){name,values}',
              limit,
              access_token: page.page_token_encrypted,
            }
          }
        )
      );
      for (const v of videosRes.data?.data || []) {
        mergeMetric(v.id, this.ztteam_extractVideoInsightsPlays(v), v.description);
      }
    } catch {
      // Ignore if /videos endpoint fails or lacks insights permission
    }

    try {
      const legacyVideosRes = await firstValueFrom(
        this.httpService.get(
          `https://graph.facebook.com/${this.API_VERSION}/${page.fb_page_id}/videos`,
          {
            params: {
              fields: 'id,views,description',
              limit,
              access_token: page.page_token_encrypted,
            }
          }
        )
      );
      for (const v of legacyVideosRes.data?.data || []) {
        mergeMetric(v.id, Number(v.views) || 0, v.description);
      }
    } catch {
      // Field views trên /videos có thể bị deprecated trên v25.0 -> bỏ qua im lặng
    }

    return resultMap;
  }

  /**
   * ZTTeam: Lấy danh sách bình luận (kèm reply lồng nhau) của 1 Post hoặc 1 Comment qua Graph API
   */
  async ztteam_getComments(pageId: string, objectId: string): Promise<any[]> {
    const page = await this.prisma.ztteam_pages.findFirst({
      where: { fb_page_id: pageId }
    });

    if (!page || !page.page_token_encrypted) {
      throw new Error('Fanpage không tồn tại hoặc chưa cấu hình token');
    }

    try {
      const response = await firstValueFrom(
        this.httpService.get(
          `https://graph.facebook.com/${this.API_VERSION}/${objectId}/comments`,
          {
            params: {
              access_token: page.page_token_encrypted,
              fields: 'id,from,message,created_time,comments{id,from,message,created_time}',
              limit: 25
            }
          }
        )
      );
      return response.data?.data || [];
    } catch (error: any) {
      this.logger.error(`Error fetching comments for ${objectId}: ${error.response?.data?.error?.message || error.message}`);
      return [];
    }
  }

  /**
   * ZTTeam: Xóa 1 Fanpage:
   * 1. Chỉ xóa các bài ĐÃ ĐĂNG (is_posted = true hoặc status = POSTED).
   * 2. Các bài CHƯA ĐĂNG (is_posted = false) được tự động chia đều (Round-Robin) cho các Fanpage còn lại của User.
   * 3. Đồng bộ lịch sử hình ảnh và video sang Fanpage mới để tránh crawl trùng lặp.
   */
  async ztteam_deletePage(pageId: string, userId: string) {
    const fs = require('fs');
    const { ztteam_getReelsPath, ztteam_getImagesPath } = require('../common/ztteam_storage.util');

    /** Kiểm tra page tồn tại và thuộc quyền user (hỗ trợ cả fb_page_id và id) */
    const isAdmin = await this.ztteam_isAdmin(userId);
    const page = await this.prisma.ztteam_pages.findFirst({
      where: { 
        OR: [
          { id: pageId },
          { fb_page_id: pageId }
        ]
      },
      include: { fb_account: true },
    });

    if (!page) {
      throw new BadRequestException('Fanpage không tồn tại');
    }

    if (!isAdmin && page.fb_account.owner_user_id !== userId) {
      throw new BadRequestException('Bạn không có quyền xóa Fanpage này');
    }

    const internalPageId = page.id;

    /** Lấy danh sách các Fanpage còn lại của chủ sở hữu để phân bổ lại các bài chưa đăng */
    const allRemainingPages = await this.prisma.ztteam_pages.findMany({
      where: {
        id: { not: internalPageId },
        fb_account: {
          owner_user_id: page.fb_account.owner_user_id,
        },
      },
      orderBy: { id: 'asc' },
    });

    const activeRemainingPages = allRemainingPages.filter(p => p.is_active !== false);
    const targetCandidatePages = activeRemainingPages.length > 0 ? activeRemainingPages : allRemainingPages;

    let deletedPostedImagesCount = 0;
    let redistributedImagesCount = 0;
    let deletedPostedReelsCount = 0;
    let redistributedReelsCount = 0;

    /** 1. XỬ LÝ BÀI ĐĂNG HÌNH ẢNH (ztteam_images) */
    const allImages = await this.prisma.ztteam_images.findMany({
      where: { page_id: internalPageId },
      orderBy: { created_at: 'asc' },
    });

    const postedImages = allImages.filter(img => img.is_posted === true || img.status === 'POSTED');
    const unpostedImages = allImages.filter(img => img.is_posted === false && img.status !== 'POSTED');

    /** 1.1 Xóa file vật lý và record của các bài ĐÃ ĐĂNG */
    for (const image of postedImages) {
      try {
        const imageDir = ztteam_getImagesPath(image.id);
        if (fs.existsSync(imageDir)) {
          fs.rmSync(imageDir, { recursive: true, force: true });
        }
      } catch (e) {
        this.logger.warn(`Error deleting posted image files for ${image.id}`, e);
      }
    }
    if (postedImages.length > 0) {
      await this.prisma.ztteam_images.deleteMany({
        where: { id: { in: postedImages.map(img => img.id) } },
      });
      deletedPostedImagesCount = postedImages.length;
    }

    /** 1.2 Phân bổ đều các bài CHƯA ĐĂNG cho các Fanpage còn lại */
    if (unpostedImages.length > 0) {
      if (targetCandidatePages.length > 0) {
        for (let i = 0; i < unpostedImages.length; i++) {
          const targetPage = targetCandidatePages[i % targetCandidatePages.length];
          const image = unpostedImages[i];

          await this.prisma.ztteam_images.update({
            where: { id: image.id },
            data: { page_id: targetPage.id },
          });

          /** Đồng bộ image_history sang Fanpage mới để tránh crawl trùng lặp */
          await this.prisma.ztteam_image_history.upsert({
            where: { page_id_wp_post_id: { page_id: targetPage.id, wp_post_id: image.wp_post_id } },
            create: { page_id: targetPage.id, wp_post_id: image.wp_post_id },
            update: {},
          });
        }
        redistributedImagesCount = unpostedImages.length;
      } else {
        /** Nếu người dùng không còn bất kỳ Fanpage nào khác, bắt buộc xóa bài chưa đăng */
        for (const image of unpostedImages) {
          try {
            const imageDir = ztteam_getImagesPath(image.id);
            if (fs.existsSync(imageDir)) {
              fs.rmSync(imageDir, { recursive: true, force: true });
            }
          } catch (e) {}
        }
        await this.prisma.ztteam_images.deleteMany({
          where: { id: { in: unpostedImages.map(img => img.id) } },
        });
      }
    }

    /** 2. XỬ LÝ VIDEO REELS (ztteam_reels) */
    const allReels = await this.prisma.ztteam_reels.findMany({
      where: { page_id: internalPageId },
      orderBy: { created_at: 'asc' },
    });

    const postedReels = allReels.filter(reel => reel.is_posted === true);
    const unpostedReels = allReels.filter(reel => reel.is_posted === false);

    /** 2.1 Xóa file vật lý và record của các Reel ĐÃ ĐĂNG */
    for (const reel of postedReels) {
      try {
        const reelDir = ztteam_getReelsPath(reel.id);
        if (fs.existsSync(reelDir)) {
          fs.rmSync(reelDir, { recursive: true, force: true });
        }
      } catch (e) {
        this.logger.warn(`Error deleting posted reel files for ${reel.id}`, e);
      }
    }
    if (postedReels.length > 0) {
      await this.prisma.ztteam_reels.deleteMany({
        where: { id: { in: postedReels.map(r => r.id) } },
      });
      deletedPostedReelsCount = postedReels.length;
    }

    /** 2.2 Phân bổ đều các Reel CHƯA ĐĂNG cho các Fanpage còn lại */
    if (unpostedReels.length > 0) {
      if (targetCandidatePages.length > 0) {
        for (let i = 0; i < unpostedReels.length; i++) {
          const targetPage = targetCandidatePages[i % targetCandidatePages.length];
          const reel = unpostedReels[i];

          await this.prisma.ztteam_reels.update({
            where: { id: reel.id },
            data: { page_id: targetPage.id },
          });

          await this.prisma.ztteam_reel_history.upsert({
            where: { page_id_wp_post_id: { page_id: targetPage.id, wp_post_id: reel.wp_post_id } },
            create: { page_id: targetPage.id, wp_post_id: reel.wp_post_id },
            update: {},
          });
        }
        redistributedReelsCount = unpostedReels.length;
      } else {
        for (const reel of unpostedReels) {
          try {
            const reelDir = ztteam_getReelsPath(reel.id);
            if (fs.existsSync(reelDir)) {
              fs.rmSync(reelDir, { recursive: true, force: true });
            }
          } catch (e) {}
        }
        await this.prisma.ztteam_reels.deleteMany({
          where: { id: { in: unpostedReels.map(r => r.id) } },
        });
      }
    }

    /** 3. Dọn dẹp lịch sử cũ và nguồn WP của Fanpage bị xóa */
    await this.prisma.ztteam_reel_history.deleteMany({ where: { page_id: internalPageId } });
    await this.prisma.ztteam_image_history.deleteMany({ where: { page_id: internalPageId } });
    await this.prisma.ztteam_page_sources.deleteMany({ where: { page_id: internalPageId } });

    /** 4. Xóa bản ghi Page */
    await this.prisma.ztteam_pages.delete({ where: { id: internalPageId } });

    /** 5. Dọn dẹp FB Account nếu không còn Fanpage nào liên kết */
    if (page.fb_account_id) {
      const remainingPages = await this.prisma.ztteam_pages.count({
        where: { fb_account_id: page.fb_account_id }
      });
      if (remainingPages === 0) {
        await this.prisma.ztteam_fb_accounts.delete({ where: { id: page.fb_account_id } }).catch(() => null);
      }
    }

    const summaryParts: string[] = [];
    if (deletedPostedImagesCount > 0 || deletedPostedReelsCount > 0) {
      summaryParts.push(`đã xóa ${deletedPostedImagesCount + deletedPostedReelsCount} bài đã đăng`);
    }
    if (redistributedImagesCount > 0 || redistributedReelsCount > 0) {
      summaryParts.push(`đã chia đều ${redistributedImagesCount + redistributedReelsCount} bài chưa đăng sang ${targetCandidatePages.length} Fanpage còn lại`);
    }

    const finalMessage = summaryParts.length > 0
      ? `Đã xóa Fanpage "${page.name}". Chi tiết: ${summaryParts.join(', ')}.`
      : `Đã xóa Fanpage "${page.name}" thành công`;

    this.logger.log(`ZTTeam deletePage: ${finalMessage}`);
    return {
      success: true,
      message: finalMessage,
      data: {
        deletedPostedImagesCount,
        redistributedImagesCount,
        deletedPostedReelsCount,
        redistributedReelsCount,
        remainingPagesCount: targetCandidatePages.length,
      }
    };
  }

  /**
   * Khắc phục rác dữ liệu: Tìm tất cả Fanpage bị trùng lặp fb_page_id,
   * gộp toàn bộ dữ liệu (Reels, History, Sources) về bản ghi gốc (bản được tạo đầu tiên),
   * sau đó xoá an toàn bản sao để dọn dẹp Database.
   */
  async ztteam_safeMergeDuplicates() {
    this.logger.log('Bắt đầu tiến trình gộp Fanpage trùng lặp (Safe Merge)...');
    
    /** Lấy tất cả Fanpage sắp xếp theo ngày tạo (cũ nhất đứng trước) */
    const pages = await this.prisma.ztteam_pages.findMany({
      orderBy: { fb_page_id: 'asc' } 
      /** Do ztteam_pages không có created_at nên ta ưu tiên id nào xuất hiện trước */
    });
    
    const groups = new Map<string, any[]>();
    for (const p of pages) {
      if (!groups.has(p.fb_page_id)) {
        groups.set(p.fb_page_id, []);
      }
      groups.get(p.fb_page_id)!.push(p);
    }
    
    const results = [];

    for (const [fb_page_id, duplicates] of groups.entries()) {
      if (duplicates.length > 1) {
        /** 
         * Ưu tiên chọn Bản gốc (Original) là trang có cấu hình đầy đủ nhất
         * (Ví dụ: có gắn Nguồn Crawler hoặc có gán Template Mặc định).
         * Tránh việc vô tình lấy trang rỗng của Manager làm gốc.
         */
        duplicates.sort((a, b) => {
          let scoreA = (a.default_reel_template_id ? 1 : 0) + (a.auto_create_enabled ? 1 : 0);
          let scoreB = (b.default_reel_template_id ? 1 : 0) + (b.auto_create_enabled ? 1 : 0);
          return scoreB - scoreA; /** Giảm dần, trang điểm cao nhất lên đầu */
        });

        const original = duplicates[0];
        const dupesToMerge = duplicates.slice(1);
        
        for (const dupe of dupesToMerge) {
          this.logger.log(`Đang gộp bản sao ${dupe.id} vào bản gốc ${original.id} (${original.name})`);
          
          /** 1. Move Reels */
          await this.prisma.ztteam_reels.updateMany({
            where: { page_id: dupe.id },
            data: { page_id: original.id }
          }).catch(() => null);
          
          /** 2. Move Images */
          await this.prisma.ztteam_images.updateMany({
            where: { page_id: dupe.id },
            data: { page_id: original.id }
          }).catch(() => null);
          
          /** 3. Move Page Sources */
          await this.prisma.ztteam_page_sources.updateMany({
            where: { page_id: dupe.id },
            data: { page_id: original.id }
          }).catch(() => null);
          
          /** 4. Move Reel History (Xử lý Unique Constraints) */
          const dupeReelHistory = await this.prisma.ztteam_reel_history.findMany({ where: { page_id: dupe.id } });
          for (const history of dupeReelHistory) {
            try {
              await this.prisma.ztteam_reel_history.update({
                where: { id: history.id },
                data: { page_id: original.id }
              });
            } catch (e) {
              /** Lịch sử này đã tồn tại ở bản gốc, ta có thể xoá bỏ bản sao */
              await this.prisma.ztteam_reel_history.delete({ where: { id: history.id } }).catch(() => null);
            }
          }
          
          /** 5. Move Image History */
          const dupeImageHistory = await this.prisma.ztteam_image_history.findMany({ where: { page_id: dupe.id } });
          for (const history of dupeImageHistory) {
            try {
              await this.prisma.ztteam_image_history.update({
                where: { id: history.id },
                data: { page_id: original.id }
              });
            } catch (e) {
              await this.prisma.ztteam_image_history.delete({ where: { id: history.id } }).catch(() => null);
            }
          }
          
          /** 6. Xoá an toàn bản sao (bây giờ đã trống rỗng) */
          await this.prisma.ztteam_pages.delete({ where: { id: dupe.id } });
          
          results.push(`Đã gộp thành công bản sao ${dupe.id} vào Fanpage gốc ${original.name} (${original.id})`);
        }
      }
    }

    if (results.length === 0) {
      return { message: 'Không phát hiện Fanpage nào bị trùng lặp.' };
    }

    return { 
      message: 'Đã dọn dẹp và gộp thành công các Fanpage trùng lặp!', 
      details: results 
    };
  }

  async ztteam_togglePageActive(pageId: string, userId: string, isActive: boolean) {
    const isAdmin = await this.ztteam_isAdmin(userId);
    const page = await this.prisma.ztteam_pages.findFirst({
      where: {
        fb_page_id: pageId,
        ...(isAdmin ? {} : { fb_account: { owner_user_id: userId } }),
      }
    });

    if (!page) {
      throw new BadRequestException('Fanpage không tồn tại hoặc bạn không có quyền truy cập');
    }

    const updated = await this.prisma.ztteam_pages.update({
      where: { id: page.id },
      data: { is_active: isActive }
    });

    return {
      success: true,
      message: isActive ? `Đã bật hoạt động cho Fanpage ${page.name}` : `Đã tắt Fanpage ${page.name}`,
      data: { id: updated.fb_page_id, isActive: updated.is_active }
    };
  }

  async ztteam_checkAccountHealth(userId: string, accountId?: string) {
    const isAdmin = await this.ztteam_isAdmin(userId);
    /** 1. Tự động dọn dẹp các bản ghi Nick FB trùng lặp bị rỗng (0 Fanpage) */
    try {
      const allAccounts = await this.prisma.ztteam_fb_accounts.findMany({
        where: isAdmin ? {} : { owner_user_id: userId },
        include: { pages: { select: { id: true } } }
      });
      
      const accByName = new Map<string, any[]>();
      for (const a of allAccounts) {
        const key = `${a.owner_user_id}:${a.fb_user_id || a.name}`;
        if (!accByName.has(key)) accByName.set(key, []);
        accByName.get(key)!.push(a);
      }

      for (const [key, group] of accByName.entries()) {
        if (group.length > 1) {
          /** Sắp xếp tài khoản có nhiều Fanpage nhất lên đầu */
          group.sort((a, b) => b.pages.length - a.pages.length);
          const primaryAcc = group[0];
          const duplicates = group.slice(1);

          for (const dupe of duplicates) {
            if (dupe.pages.length === 0) {
              /** Xóa an toàn tài khoản rỗng trùng lặp */
              await this.prisma.ztteam_fb_accounts.delete({ where: { id: dupe.id } }).catch(() => null);
            } else {
              /** Chuyển Fanpage sang tài khoản chính rồi xóa tài khoản phụ */
              await this.prisma.ztteam_pages.updateMany({
                where: { fb_account_id: dupe.id },
                data: { fb_account_id: primaryAcc.id }
              }).catch(() => null);
              await this.prisma.ztteam_fb_accounts.delete({ where: { id: dupe.id } }).catch(() => null);
            }
          }
        }
      }
    } catch (e: any) {
      this.logger.warn(`Deduplicate fb accounts failed: ${e.message}`);
    }

    const whereAccount: any = isAdmin ? {} : { owner_user_id: userId };
    if (accountId) whereAccount.id = accountId;

    const accounts = await this.prisma.ztteam_fb_accounts.findMany({
      where: whereAccount,
      include: { pages: true }
    });

    const results: any[] = [];
    const sentAccountAlerts = new Set<string>();

    for (const acc of accounts) {
      const activePages = acc.pages.filter(p => p.is_active !== false);
      if (activePages.length === 0) {
        /** Skip checking account token if all pages are manually disabled */
        continue;
      }

      let isAccValid = true;
      let accErrorMsg = '';

      /** 1. Check FB User Token via Graph API */
      try {
        await firstValueFrom(
          this.httpService.get(`https://graph.facebook.com/${this.API_VERSION}/me`, {
            params: { access_token: acc.user_token_encrypted }
          })
        );
      } catch (err: any) {
        isAccValid = false;
        accErrorMsg = err.response?.data?.error?.message || err.message || 'Token hết hạn hoặc Nick bị checkpoint/đổi MK';
      }

      /** If User Token is invalid */
      if (!isAccValid) {
        /** Nếu Nick FB có 0 Fanpage ➔ Tự động xóa sạch tài khoản rỗng bị đứt kết nối khỏi DB */
        if (acc.pages.length === 0) {
          await this.prisma.ztteam_fb_accounts.delete({ where: { id: acc.id } }).catch(() => null);
          continue;
        }

        await this.prisma.ztteam_fb_accounts.update({
          where: { id: acc.id },
          data: { status: 'expired' }
        });

        await this.prisma.ztteam_pages.updateMany({
          where: { fb_account_id: acc.id },
          data: { token_status: 'expired' }
        });

        const alertKey = `${acc.fb_user_id || acc.name}`;
        if (!sentAccountAlerts.has(alertKey)) {
          sentAccountAlerts.add(alertKey);

          const affectedPages = activePages.map(p => p.name).join(', ');
          const warnMsg = this.telegramService.ztteam_formatAlert({
            systemName: 'Giám Sát Token Facebook (Graph API)',
            fanpageName: affectedPages,
            step: 'Kiểm tra tính hợp lệ của User Token Facebook',
            rawError: accErrorMsg,
            nextAction: 'Vui lòng đăng nhập lại tài khoản Facebook trên giao diện Web để cấp lại Token mới!',
            memberEmail: acc.name,
          });
          await this.telegramService.ztteam_sendMessage(warnMsg);
        }

        results.push({
          accountId: acc.id,
          accountName: acc.name,
          status: 'expired',
          error: accErrorMsg,
          pages: acc.pages.map(p => ({ pageId: p.fb_page_id, name: p.name, status: 'expired' }))
        });

        continue;
      }

      /** Account token valid */
      await this.prisma.ztteam_fb_accounts.update({
        where: { id: acc.id },
        data: { status: 'active' }
      });

      /** 2. Check each Page Token */
      const pageResults: any[] = [];
      for (const p of acc.pages) {
        if (p.is_active === false) continue;

        let isPageValid = true;
        let pageErrorMsg = '';
        let followerCountFromFb: number | undefined = undefined;

        try {
          const pageRes = await firstValueFrom(
            this.httpService.get(`https://graph.facebook.com/${this.API_VERSION}/${p.fb_page_id}`, {
              params: { fields: 'id,name,followers_count,fan_count', access_token: p.page_token_encrypted }
            })
          );
          if (pageRes.data?.followers_count !== undefined || pageRes.data?.fan_count !== undefined) {
            const f1 = Number(pageRes.data.followers_count) || 0;
            const f2 = Number(pageRes.data.fan_count) || 0;
            followerCountFromFb = Math.max(f1, f2);
          }

          /** Thử fallback bằng user token nếu followerCountFromFb vẫn bằng 0 */
          if (followerCountFromFb === 0 && acc.user_token_encrypted) {
            try {
              const userTokenRes = await firstValueFrom(
                this.httpService.get(`https://graph.facebook.com/${this.API_VERSION}/${p.fb_page_id}`, {
                  params: { fields: 'followers_count,fan_count', access_token: acc.user_token_encrypted }
                })
              );
              if (userTokenRes.data?.followers_count !== undefined || userTokenRes.data?.fan_count !== undefined) {
                const uf1 = Number(userTokenRes.data.followers_count) || 0;
                const uf2 = Number(userTokenRes.data.fan_count) || 0;
                followerCountFromFb = Math.max(uf1, uf2);
              }
            } catch (uErr: any) {
              /** Bỏ qua nếu user token không đọc được */
            }
          }
        } catch (err: any) {
          /** Thử fallback bằng user_token_encrypted của nick quản lý khi page token lỗi */
          if (acc.user_token_encrypted) {
            try {
              const fbFallbackRes = await firstValueFrom(
                this.httpService.get(`https://graph.facebook.com/${this.API_VERSION}/${p.fb_page_id}`, {
                  params: { fields: 'id,name,followers_count,fan_count', access_token: acc.user_token_encrypted }
                })
              );
              if (fbFallbackRes.data?.followers_count !== undefined || fbFallbackRes.data?.fan_count !== undefined) {
                const f1 = Number(fbFallbackRes.data.followers_count) || 0;
                const f2 = Number(fbFallbackRes.data.fan_count) || 0;
                followerCountFromFb = Math.max(f1, f2);
              }
            } catch (fallbackErr: any) {
              /** Bỏ qua nếu fallback cũng lỗi */
            }
          }
          isPageValid = false;
          pageErrorMsg = err.response?.data?.error?.message || err.message;
        }

        const newStatus = isPageValid ? 'active' : 'expired';
        const pageUpdateData: any = { token_status: newStatus, last_checked: new Date() };
        if (followerCountFromFb !== undefined) {
          pageUpdateData.follower_count = followerCountFromFb;
        }
        await this.prisma.ztteam_pages.update({
          where: { id: p.id },
          data: pageUpdateData
        });

        if (!isPageValid) {
          const warnMsg = this.telegramService.ztteam_formatAlert({
            systemName: 'Giám Sát Token Fanpage',
            fanpageName: p.name,
            step: 'Kiểm tra Page Access Token qua Graph API',
            rawError: pageErrorMsg || 'Token Fanpage hết hạn hoặc bị thu hồi quyền',
            nextAction: 'Vui lòng kết nối lại tài khoản Facebook trên Web để cấp mới Token cho Fanpage!',
            memberEmail: acc.name,
          });
          await this.telegramService.ztteam_sendMessage(warnMsg);
        }

        pageResults.push({
          pageId: p.fb_page_id,
          name: p.name,
          status: newStatus,
          error: pageErrorMsg || null
        });
      }

      results.push({
        accountId: acc.id,
        accountName: acc.name,
        status: 'active',
        pages: pageResults
      });
    }

    return {
      success: true,
      message: 'Đã kiểm tra xong sức khỏe Token tài khoản Facebook và Fanpage',
      data: results
    };
  }

  async ztteam_getConnectedAccounts(userId: string) {
    const isAdmin = await this.ztteam_isAdmin(userId);
    const accounts = await this.prisma.ztteam_fb_accounts.findMany({
      where: isAdmin ? {} : { owner_user_id: userId },
      include: {
        pages: {
          select: { fb_page_id: true, name: true },
          orderBy: { name: 'asc' },
        }
      },
      orderBy: { created_at: 'desc' }
    });

    return accounts.map(acc => ({
      id: acc.id,
      fbUserId: acc.fb_user_id,
      name: acc.name,
      status: acc.status,
      pagesCount: acc.pages.length,
      pages: acc.pages.map(p => ({ id: p.fb_page_id, name: p.name })),
      createdAt: acc.created_at,
      updatedAt: acc.updated_at
    }));
  }

  async ztteam_deleteAccount(accountId: string, userId: string) {
    const isAdmin = await this.ztteam_isAdmin(userId);
    const acc = await this.prisma.ztteam_fb_accounts.findFirst({
      where: { id: accountId, ...(isAdmin ? {} : { owner_user_id: userId }) }
    });

    if (!acc) {
      throw new BadRequestException('Tài khoản Facebook không tồn tại hoặc bạn không có quyền xóa');
    }

    /** Xóa tuần tự từng Fanpage thuộc tài khoản này để bảo lưu và chia đều bài chưa đăng */
    const pages = await this.prisma.ztteam_pages.findMany({
      where: { fb_account_id: accountId }
    });
    for (const p of pages) {
      try {
        await this.ztteam_deletePage(p.id, userId);
      } catch (e: any) {
        this.logger.warn(`Không thể xóa Fanpage ${p.id} khi xóa account: ${e.message}`);
      }
    }

    await this.prisma.ztteam_fb_accounts.delete({ where: { id: accountId } }).catch(() => null);

    return {
      success: true,
      message: `Đã xóa tài khoản Facebook ${acc.name} thành công!`
    };
  }

  async ztteam_autoCommentLink(pageId: string, fbPostId: string, manualLink?: string) {
    const page = await this.prisma.ztteam_pages.findFirst({
      where: { fb_page_id: pageId }
    });
    if (!page) throw new BadRequestException('Không tìm thấy Fanpage trong hệ thống');

    let trackingLink = '';
    
    /** Handle PAGEID_POSTID format from Facebook */
    const shortId = fbPostId.includes('_') ? fbPostId.split('_')[1] : fbPostId;

    if (manualLink) {
      trackingLink = manualLink;
      const utmCampaign = 'ztteam_auto_manual';
      trackingLink = `${trackingLink}${trackingLink.includes('?') ? '&' : '?'}utm_source=facebook&utm_medium=manual&utm_campaign=${utmCampaign}`;
    } else {
      const reel = await this.prisma.ztteam_reels.findFirst({
        where: { OR: [{ fb_post_id: fbPostId }, { fb_post_id: shortId }] }
      });
      const image = await this.prisma.ztteam_images.findFirst({
        where: { OR: [{ fb_post_id: fbPostId }, { fb_post_id: shortId }] }
      });

      const record = reel || image;
      if (!record) throw new BadRequestException('Bài viết này không được tạo từ hệ thống (Không tìm thấy trên Database)');
      if (!record.wp_post_url) throw new BadRequestException('Bài viết này không có link nguồn (wp_post_url)');

      trackingLink = record.wp_post_url;
      const utmMedium = reel ? 'reel' : 'image';
      const utmCampaign = 'ztteam_auto';
      trackingLink = `${trackingLink}${trackingLink.includes('?') ? '&' : '?'}utm_source=facebook&utm_medium=${utmMedium}&utm_campaign=${utmCampaign}`;
    }

    const prefixes = ['👉 See details here:', '🔗 Original article link:', '👇 Full article link:'];
    const prefixIndex = Math.floor(Math.random() * prefixes.length);
    const message = `${prefixes[prefixIndex]}\n${trackingLink}`;

    try {
      const response = await firstValueFrom(
        this.httpService.post(`https://graph.facebook.com/${this.API_VERSION}/${fbPostId}/comments`, null, {
          params: {
            message: message,
            access_token: page.page_token_encrypted
          }
        })
      );
      return { success: true, message: 'Đã tự động bốc link và thả comment thành công!', id: response.data.id };
    } catch (error: any) {
      throw new BadRequestException(error.response?.data?.error?.message || error.message || 'Lỗi khi comment qua API Facebook');
    }
  }

  /**
   * ZTTeam: Tự động phân tích chủ đề Fanpage và tạo bộ nhận diện Avatar (1:1) & Cover (16:9) bằng AI Sáng Tạo
   */
  async ztteam_generatePageBranding(internalPageId: string) {
    const page = await this.prisma.ztteam_pages.findFirst({
      where: {
        OR: [
          { fb_page_id: internalPageId },
          { id: internalPageId }
        ]
      },
      include: {
        sources: {
          where: { is_active: true }
        }
      }
    });

    if (!page) {
      throw new BadRequestException('Fanpage không tồn tại');
    }

    /** 1. Lấy thông tin nguồn website và các bài viết gần nhất trong kho để nắm bắt chủ đề */
    let connectedSite: string | null = null;
    if (page.sources && page.sources.length > 0 && page.sources[0].target_site_id) {
      const site = await this.prisma.ztteam_target_sites.findUnique({
        where: { id: page.sources[0].target_site_id }
      });
      connectedSite = site?.wp_url || null;
    }

    const recentImages = await this.prisma.ztteam_images.findMany({
      where: { page_id: page.id },
      orderBy: { created_at: 'desc' },
      take: 3,
      select: { wp_post_title: true }
    });
    const recentReels = await this.prisma.ztteam_reels.findMany({
      where: { page_id: page.id },
      orderBy: { created_at: 'desc' },
      take: 3,
      select: { wp_post_title: true }
    });

    const recentTitles = [
      ...recentImages.map(i => i.wp_post_title),
      ...recentReels.map(r => r.wp_post_title)
    ].filter(Boolean).slice(0, 5);

    this.logger.log(`Tạo bộ nhận diện AI cho Page "${page.name}" (Site: ${connectedSite}, Topics: ${recentTitles.length})`);

    /** 2. Sử dụng OpenAI sáng tạo 2 prompt mỹ thuật chuẩn xác cho Avatar và Cover */
    const prompts = await this.aiService.ztteam_generateBrandingPrompts({
      pageName: page.name,
      category: page.category,
      siteUrl: connectedSite,
      tags: page.tags,
      recentTitles
    });

    /** 3. Gọi tạo ảnh Avatar 1:1 */
    this.logger.log(`Đang sinh Avatar 1:1 với prompt: ${prompts.avatarPrompt}`);
    const avatarResult = await this.ztteam_renderImageSmartFallback(prompts.avatarPrompt, '1:1');

    /** ZTTeam: Lưu ngay lập tức Avatar vào Database để nếu bước tạo Cover gặp lỗi thì Avatar vẫn an toàn */
    await this.prisma.ztteam_pages.update({
      where: { id: page.id },
      data: {
        avatar: avatarResult.imageUrl,
        branding_avatar_url: avatarResult.imageUrl,
        branding_avatar_prompt: prompts.avatarPrompt,
      } as any
    });

    /** 4. Gọi tạo ảnh Cover 16:9 */
    this.logger.log(`Đang sinh Cover 16:9 với prompt: ${prompts.coverPrompt}`);
    let coverResult: any = null;
    try {
      coverResult = await this.ztteam_renderImageSmartFallback(prompts.coverPrompt, '16:9');
      await this.prisma.ztteam_pages.update({
        where: { id: page.id },
        data: {
          cover_url: coverResult.imageUrl,
          branding_cover_url: coverResult.imageUrl,
          branding_cover_prompt: prompts.coverPrompt,
        } as any
      });
    } catch (coverErr: any) {
      this.logger.warn(`Lỗi tạo Ảnh bìa Cover cho Page ${page.name}: ${coverErr.message}`);
    }

    /** 5. ZTTeam: Tự động áp dụng ngay Avatar & Ảnh bìa lên Fanpage Facebook qua Meta Graph API */
    let appliedToFacebook = false;
    let applyMessage = '';
    try {
      this.logger.log(`Tự động áp dụng Avatar & Ảnh bìa lên Facebook cho Page "${page.name}"...`);
      const applyRes = await this.ztteam_applyPageBranding(page.id, {
        avatarUrl: avatarResult.imageUrl,
        avatarLocalPath: avatarResult.localPath,
        coverUrl: coverResult?.imageUrl || null,
        coverLocalPath: coverResult?.localPath || null,
      });
      appliedToFacebook = true;
      applyMessage = applyRes?.message || 'Đã áp dụng thành công lên Facebook!';
      this.logger.log(`[Branding Auto-Apply] Thành công: ${applyMessage}`);
    } catch (applyErr: any) {
      applyMessage = `Lỗi áp dụng lên Facebook: ${applyErr?.message || String(applyErr)}`;
      this.logger.warn(`[Branding Auto-Apply] ${applyMessage}`);
    }

    return {
      success: true,
      pageId: page.id,
      fbPageId: page.fb_page_id,
      pageName: page.name,
      avatarUrl: avatarResult.imageUrl,
      avatarLocalPath: avatarResult.localPath,
      avatarPrompt: prompts.avatarPrompt,
      coverUrl: coverResult?.imageUrl || null,
      coverLocalPath: coverResult?.localPath || null,
      coverPrompt: prompts.coverPrompt,
      avatarEngine: avatarResult.engine,
      coverEngine: coverResult?.engine || null,
      appliedToFacebook,
      applyMessage,
    };
  }

  /**
   * ZTTeam: Tạo ảnh bằng Google Gemini API
   * Hỗ trợ model gemini-2.5-flash-image, imagen-3.0 và gemini-2.0-flash
   */
  async ztteam_renderImageWithGemini(prompt: string, aspectRatio: '1:1' | '16:9'): Promise<{
    imageUrl: string;
    localPath: string;
    engine: 'gemini';
  }> {
    const fs = require('fs');
    const path = require('path');
    const { ztteam_getStorageRoot } = require('../common/ztteam_storage.util');

    const settingRec = await this.prisma.ztteam_settings.findUnique({
      where: { key: 'gemini_api_key' },
    });
    const geminiKey = (settingRec?.value || process.env.GEMINI_API_KEY || '').trim();

    if (!geminiKey) {
      throw new BadRequestException('Chưa cấu hình API Key Google Gemini (gemini_api_key) trong Cài Đặt Hệ Thống.');
    }

    const brandingDir = path.join(ztteam_getStorageRoot(), 'branding');
    if (!fs.existsSync(brandingDir)) {
      fs.mkdirSync(brandingDir, { recursive: true });
    }

    const orientationDesc = aspectRatio === '1:1'
      ? 'square 1:1 aspect ratio profile icon or avatar logo'
      : 'wide 16:9 aspect ratio panoramic cinematic social media cover banner';
    const styledPrompt = `${prompt}. High aesthetic quality, sharp crisp details, modern typography, ${orientationDesc}, 4k resolution style, clean composition, vibrant colors.`;

    let imageBuffer: Buffer | null = null;
    let lastError: any = null;

    // 1. Thử lần lượt các model Gemini sinh ảnh chính thức
    const geminiImageModels = [
      'gemini-2.5-flash-image',
      'gemini-3.1-flash-lite-image',
      'gemini-3.1-flash-image',
      'gemini-3-pro-image'
    ];

    for (const model of geminiImageModels) {
      if (imageBuffer) break;
      try {
        this.logger.log(`[Gemini Branding] Đang tạo ảnh (${aspectRatio}) bằng Google Gemini ${model}...`);
        const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiKey}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: styledPrompt }] }]
          })
        });

        if (res.ok) {
          const data = await res.json();
          const candidate = data?.candidates?.[0];
          const part = candidate?.content?.parts?.find((p: any) => p.inlineData?.data);
          if (part?.inlineData?.data) {
            imageBuffer = Buffer.from(part.inlineData.data, 'base64');
            this.logger.log(`[Gemini Branding] Tạo ảnh thành công bằng model Google Gemini: ${model}!`);
            break;
          }
        } else {
          const errText = await res.text();
          this.logger.warn(`[Gemini Branding] ${model} (${res.status}): ${errText.substring(0, 150)}`);
        }
      } catch (err: any) {
        lastError = err;
        this.logger.warn(`[Gemini Branding] Lỗi gọi model ${model}: ${err.message}`);
      }
    }

    // 2. Fallback an toàn sang OpenAI DALL-E (nếu có key) để đảm bảo tác vụ của người dùng không bao giờ bị gián đoạn
    if (!imageBuffer) {
      const openAiRec = await this.prisma.ztteam_settings.findUnique({ where: { key: 'openai_api_key' } });
      const openAiKey = openAiRec?.value || process.env.OPENAI_API_KEY;
      if (openAiKey) {
        this.logger.warn(`[Gemini Branding] Các model Gemini đều bận/hết quota, kích hoạt dự phòng OpenAI DALL-E...`);
        try {
          const dalleResult = await this.aiService.ztteam_renderImageWithDallE(styledPrompt, aspectRatio);
          return {
            imageUrl: dalleResult.imageUrl,
            localPath: dalleResult.localPath,
            engine: 'gemini' as any,
          };
        } catch (dalleErr: any) {
          this.logger.warn(`[DALL-E Fallback] Lỗi: ${dalleErr.message}`);
        }
      }

      throw new BadRequestException(`Không thể tạo ảnh qua Google Gemini: ${lastError?.message || 'Google API không phản hồi dữ liệu ảnh. Vui lòng kiểm tra lại API Key Gemini trong Cài Đặt Hệ Thống.'}`);
    }

    const filename = `gemini_${aspectRatio === '1:1' ? 'avatar' : 'cover'}_${Date.now()}_${Math.random().toString(36).substring(7)}.png`;
    const localPath = path.join(brandingDir, filename);
    fs.writeFileSync(localPath, imageBuffer);
    const imageUrl = `/storage/branding/${filename}`;

    return {
      imageUrl,
      localPath,
      engine: 'gemini',
    };
  }

  /**
   * ZTTeam: Tạo ảnh bằng Gemini
   */
  async ztteam_renderImageSmartFallback(prompt: string, aspectRatio: '1:1' | '16:9'): Promise<{
    imageUrl: string;
    localPath: string;
    engine: 'gemini';
  }> {
    return this.ztteam_renderImageWithGemini(prompt, aspectRatio);
  }

  /**
   * ZTTeam: Tạo lại riêng Avatar (1:1) hoặc Cover (16:9) nếu muốn đổi phương án khác
   */
  async ztteam_regenerateBrandingItem(internalPageId: string, type: 'avatar' | 'cover', prompt?: string) {
    const page = await this.prisma.ztteam_pages.findFirst({
      where: {
        OR: [
          { fb_page_id: internalPageId },
          { id: internalPageId }
        ]
      },
      include: {
        sources: {
          where: { is_active: true }
        }
      }
    });

    if (!page) {
      throw new BadRequestException('Fanpage không tồn tại');
    }

    let activePrompt = prompt;
    if (!activePrompt || activePrompt.trim().length === 0) {
      let connectedSite: string | null = null;
      if (page.sources && page.sources.length > 0 && page.sources[0].target_site_id) {
        const site = await this.prisma.ztteam_target_sites.findUnique({
          where: { id: page.sources[0].target_site_id }
        });
        connectedSite = site?.wp_url || null;
      }
      const recentImages = await this.prisma.ztteam_images.findMany({
        where: { page_id: page.id },
        orderBy: { created_at: 'desc' },
        take: 3,
        select: { wp_post_title: true }
      });
      const recentTitles = recentImages.map(i => i.wp_post_title).filter(Boolean);

      const prompts = await this.aiService.ztteam_generateBrandingPrompts({
        pageName: page.name,
        category: page.category,
        siteUrl: connectedSite,
        tags: page.tags,
        recentTitles
      });

      activePrompt = type === 'avatar' ? prompts.avatarPrompt : prompts.coverPrompt;
    }

    const aspectRatio = type === 'avatar' ? '1:1' : '16:9';
    const result = await this.ztteam_renderImageSmartFallback(activePrompt, aspectRatio);

    /** ZTTeam: Cập nhật dữ liệu vừa vẽ lại vào Database */
    if (type === 'avatar') {
      await this.prisma.ztteam_pages.update({
        where: { id: page.id },
        data: {
          avatar: result.imageUrl,
          branding_avatar_url: result.imageUrl,
          branding_avatar_prompt: activePrompt,
        } as any
      });
    } else {
      await this.prisma.ztteam_pages.update({
        where: { id: page.id },
        data: {
          cover_url: result.imageUrl,
          branding_cover_url: result.imageUrl,
          branding_cover_prompt: activePrompt,
        } as any
      });
    }

    /** ZTTeam: Tự động cập nhật ngay ảnh vừa vẽ lại lên Fanpage Facebook */
    try {
      this.logger.log(`Tự động cập nhật ${type} vừa vẽ lại lên Facebook cho Page "${page.name}"...`);
      if (type === 'avatar') {
        await this.ztteam_applyPageBranding(page.id, {
          avatarUrl: result.imageUrl,
          avatarLocalPath: result.localPath,
        });
      } else {
        await this.ztteam_applyPageBranding(page.id, {
          coverUrl: result.imageUrl,
          coverLocalPath: result.localPath,
        });
      }
      this.logger.log(`Đã cập nhật ${type} lên Facebook thành công cho Page "${page.name}"!`);
    } catch (applyErr: any) {
      this.logger.warn(`Lỗi cập nhật ${type} lên Facebook cho Page "${page.name}": ${applyErr.message}`);
    }

    return {
      success: true,
      type,
      imageUrl: result.imageUrl,
      localPath: result.localPath,
      prompt: activePrompt,
      engine: result.engine
    };
  }

  /**
   * ZTTeam: Gắn Avatar và/hoặc Ảnh bìa lên Fanpage Facebook qua Meta Graph API
   */
  async ztteam_applyPageBranding(internalPageId: string, data: {
    avatarUrl?: string;
    coverUrl?: string;
    avatarLocalPath?: string;
    coverLocalPath?: string;
  }) {
    const page = await this.prisma.ztteam_pages.findFirst({
      where: {
        OR: [
          { fb_page_id: internalPageId },
          { id: internalPageId }
        ]
      }
    });

    if (!page || !page.page_token_encrypted) {
      throw new BadRequestException('Fanpage không tồn tại hoặc chưa có Token hợp lệ');
    }

    const FormData = require('form-data');
    const fs = require('fs');
    const path = require('path');
    const { ztteam_getStorageRoot } = require('../common/ztteam_storage.util');

    /** Helper tìm đường dẫn file cục bộ từ URL hoặc localPath */
    const resolveLocalPath = async (rawPath?: string, rawUrl?: string): Promise<string | null> => {
      if (rawPath && fs.existsSync(rawPath)) return rawPath;
      if (rawUrl) {
        /** Nếu URL có dạng http://.../storage/... hoặc /storage/... */
        const storageMatch = rawUrl.match(/\/storage\/(.+)$/);
        if (storageMatch) {
          const candidate = path.join(ztteam_getStorageRoot(), storageMatch[1]);
          if (fs.existsSync(candidate)) return candidate;
        }
        /** Nếu URL từ internet bên ngoài, tải tạm về */
        if (rawUrl.startsWith('http://') || rawUrl.startsWith('https://')) {
          try {
            const resp = await fetch(rawUrl);
            if (resp.ok) {
              const buffer = Buffer.from(await resp.arrayBuffer());
              const tempFile = path.join(ztteam_getStorageRoot(), 'branding', `temp_${Date.now()}_${Math.random().toString(36).substring(7)}.png`);
              fs.mkdirSync(path.dirname(tempFile), { recursive: true });
              fs.writeFileSync(tempFile, buffer);
              return tempFile;
            }
          } catch (e: any) {
            this.logger.warn(`Không thể tải ảnh tạm từ ${rawUrl}: ${e.message}`);
          }
        }
      }
      return null;
    };

    let updatedAvatar = false;
    let updatedCover = false;

    /** 1. Gắn Avatar nếu có */
    const avatarFilePath = await resolveLocalPath(data.avatarLocalPath, data.avatarUrl);
    if (avatarFilePath) {
      try {
        this.logger.log(`Đang tải ảnh Avatar lên Facebook cho Page ${page.name}...`);
        /** Bước 1a: Upload ảnh đại diện vào photos của Page với published=false để lấy photoId */
        const avatarUploadForm = new FormData();
        avatarUploadForm.append('access_token', page.page_token_encrypted);
        avatarUploadForm.append('published', 'false');
        avatarUploadForm.append('source', fs.createReadStream(avatarFilePath));

        const uploadRes = await firstValueFrom(
          this.httpService.post(
            `https://graph.facebook.com/${this.API_VERSION}/${page.fb_page_id}/photos`,
            avatarUploadForm,
            { headers: avatarUploadForm.getHeaders(), maxBodyLength: Infinity }
          )
        );

        const avatarPhotoId = uploadRes.data?.id;
        if (!avatarPhotoId) {
          throw new Error('Meta không trả về Photo ID của ảnh đại diện');
        }

        /** Bước 1b: Gán photoId làm Profile Picture qua API /{page-id}/picture */
        await firstValueFrom(
          this.httpService.post(
            `https://graph.facebook.com/${this.API_VERSION}/${page.fb_page_id}/picture`,
            null,
            {
              params: {
                photo: avatarPhotoId,
                access_token: page.page_token_encrypted
              }
            }
          )
        );
        updatedAvatar = true;
      } catch (err: any) {
        this.logger.error(`Lỗi cập nhật Avatar trên Facebook: ${err.response?.data?.error?.message || err.message}`);
        throw new BadRequestException(`Lỗi cập nhật Avatar Facebook: ${err.response?.data?.error?.message || err.message}`);
      }
    }

    /** 2. Gắn Ảnh bìa nếu có */
    const coverFilePath = await resolveLocalPath(data.coverLocalPath, data.coverUrl);
    if (coverFilePath) {
      try {
        this.logger.log(`Đang gửi lệnh đổi Ảnh bìa lên Facebook cho Page ${page.name}...`);
        /** Bước 2a: Tải ảnh vào album của Page với cờ published=false để không spam bảng tin */
        const coverUploadForm = new FormData();
        coverUploadForm.append('access_token', page.page_token_encrypted);
        coverUploadForm.append('published', 'false');
        coverUploadForm.append('source', fs.createReadStream(coverFilePath));

        const uploadRes = await firstValueFrom(
          this.httpService.post(
            `https://graph.facebook.com/${this.API_VERSION}/${page.fb_page_id}/photos`,
            coverUploadForm,
            { headers: coverUploadForm.getHeaders(), maxBodyLength: Infinity }
          )
        );

        const photoId = uploadRes.data?.id;
        if (!photoId) {
          throw new Error('Meta không trả về Photo ID của ảnh bìa');
        }

        /** Bước 2b: Gán photoId làm ảnh bìa chính thức */
        await firstValueFrom(
          this.httpService.post(
            `https://graph.facebook.com/${this.API_VERSION}/${page.fb_page_id}`,
            null,
            {
              params: {
                cover: photoId,
                offset_y: 0,
                access_token: page.page_token_encrypted
              }
            }
          )
        );
        updatedCover = true;
      } catch (err: any) {
        this.logger.error(`Lỗi cập nhật Ảnh bìa trên Facebook: ${err.response?.data?.error?.message || err.message}`);
        throw new BadRequestException(`Lỗi cập nhật Ảnh bìa Facebook: ${err.response?.data?.error?.message || err.message}`);
      }
    }

    if (!updatedAvatar && !updatedCover) {
      throw new BadRequestException('Không tìm thấy file ảnh đại diện hoặc ảnh bìa hợp lệ để tải lên Facebook. Vui lòng bấm Tạo Bộ Nhận Diện trước.');
    }

    /** 3. Cập nhật URL Avatar & Cover mới trong cơ sở dữ liệu để Web Tool đồng bộ */
    const updateData: any = {};
    if (updatedAvatar) {
      updateData.avatar = `https://graph.facebook.com/${page.fb_page_id}/picture?type=large&_t=${Date.now()}`;
      if (data.avatarUrl) {
        updateData.branding_avatar_url = data.avatarUrl;
      }
    }
    if (updatedCover) {
      if (data.coverUrl) {
        updateData.cover_url = data.coverUrl;
        updateData.branding_cover_url = data.coverUrl;
      }
    }
    if (Object.keys(updateData).length > 0) {
      await this.prisma.ztteam_pages.update({
        where: { id: page.id },
        data: updateData
      });
    }

    return {
      success: true,
      message: `Đã áp dụng thành công ${[updatedAvatar ? 'Avatar' : null, updatedCover ? 'Ảnh bìa' : null].filter(Boolean).join(' và ')} lên Fanpage "${page.name}"!`,
      newAvatarUrl: `https://graph.facebook.com/${page.fb_page_id}/picture?type=large&_t=${Date.now()}`,
      newCoverUrl: data.coverUrl || null
    };
  }

  /**
   * ZTTeam: Upload ảnh đại diện hoặc ảnh bìa thủ công từ máy tính lên hệ thống
   */
  async ztteam_uploadBrandingImage(
    internalPageId: string,
    file: any,
    type: 'avatar' | 'cover'
  ) {
    const page = await this.prisma.ztteam_pages.findFirst({
      where: {
        OR: [
          { fb_page_id: internalPageId },
          { id: internalPageId }
        ]
      }
    });

    if (!page) {
      throw new BadRequestException('Fanpage không tồn tại');
    }

    if (!file) {
      throw new BadRequestException('Không tìm thấy file ảnh tải lên');
    }

    const imageUrl = `/storage/branding/${file.filename}`;
    const localPath = file.path;

    const updateData: any = {};
    if (type === 'avatar') {
      updateData.avatar = imageUrl;
      updateData.branding_avatar_url = imageUrl;
      updateData.branding_avatar_prompt = `Ảnh tải lên thủ công: ${file.originalname}`;
    } else {
      updateData.cover_url = imageUrl;
      updateData.branding_cover_url = imageUrl;
      updateData.branding_cover_prompt = `Ảnh tải lên thủ công: ${file.originalname}`;
    }

    await this.prisma.ztteam_pages.update({
      where: { id: page.id },
      data: updateData
    });

    this.logger.log(`[Branding Upload] Đã upload ${type} cho Page "${page.name}" thành công: ${imageUrl}`);

    return {
      success: true,
      message: `Tải lên ${type === 'avatar' ? 'Ảnh đại diện' : 'Ảnh bìa'} thành công! Hãy kiểm tra bản xem trước.`,
      type,
      imageUrl,
      localPath,
      pageId: page.id,
      prompt: `Ảnh tải lên thủ công: ${file.originalname}`,
    };
  }

  /**
   * ZTTeam: Cập nhật Hạng mục Page (Category) trong CSDL và đồng bộ lên Facebook Graph API nếu được hỗ trợ
  /**
   * ZTTeam: Bảng đối soát Hạng mục Fanpage Facebook chuẩn Meta Graph API
   */
  private readonly FB_OFFICIAL_CATEGORIES: Record<string, { id: string; name: string }> = {
    // Thẩm mỹ viện
    '199236533423806': { id: '199236533423806', name: 'Thẩm mỹ viện' },
    'thẩm mỹ viện': { id: '199236533423806', name: 'Thẩm mỹ viện' },
    'beauty salon': { id: '199236533423806', name: 'Thẩm mỹ viện' },

    // Trang web tin tức và truyền thông
    '2709': { id: '2709', name: 'Trang web tin tức và truyền thông' },
    'trang web tin tức và truyền thông': { id: '2709', name: 'Trang web tin tức và truyền thông' },
    'tin tức & truyền thông': { id: '2709', name: 'Trang web tin tức và truyền thông' },
    'tin tức': { id: '2709', name: 'Trang web tin tức và truyền thông' },
    'news & media website': { id: '2709', name: 'Trang web tin tức và truyền thông' },

    // Người sáng tạo nội dung số
    '1602034176774683': { id: '1602034176774683', name: 'Người sáng tạo nội dung số' },
    'người sáng tạo nội dung số': { id: '1602034176774683', name: 'Người sáng tạo nội dung số' },
    'digital creator': { id: '1602034176774683', name: 'Người sáng tạo nội dung số' },

    // Trang web giải trí
    '2705': { id: '2705', name: 'Trang web giải trí' },
    'trang web giải trí': { id: '2705', name: 'Trang web giải trí' },
    'entertainment website': { id: '2705', name: 'Trang web giải trí' },

    // Giải trí
    '129417183848258': { id: '129417183848258', name: 'Giải trí' },
    'giải trí': { id: '129417183848258', name: 'Giải trí' },
    'just for fun': { id: '129417183848258', name: 'Giải trí' },

    // Cộng đồng
    '2612': { id: '2612', name: 'Cộng đồng' },
    'cộng đồng': { id: '2612', name: 'Cộng đồng' },
    'community': { id: '2612', name: 'Cộng đồng' },

    // Làm đẹp, mỹ phẩm & chăm sóc cá nhân
    '139225689474222': { id: '139225689474222', name: 'Làm đẹp, mỹ phẩm & chăm sóc cá nhân' },
    'làm đẹp, mỹ phẩm & chăm sóc cá nhân': { id: '139225689474222', name: 'Làm đẹp, mỹ phẩm & chăm sóc cá nhân' },
    'sức khỏe & làm đẹp': { id: '139225689474222', name: 'Làm đẹp, mỹ phẩm & chăm sóc cá nhân' },
    'beauty, cosmetic & personal care': { id: '139225689474222', name: 'Làm đẹp, mỹ phẩm & chăm sóc cá nhân' },

    // Blog cá nhân
    '2700': { id: '2700', name: 'Blog cá nhân' },
    'blog cá nhân': { id: '2700', name: 'Blog cá nhân' },
    'personal blog': { id: '2700', name: 'Blog cá nhân' },

    // Film / Phim ảnh
    '1105': { id: '1105', name: 'Film' },
    'film': { id: '1105', name: 'Film' },
    'movie': { id: '1105', name: 'Film' },
    'phim ảnh': { id: '1105', name: 'Film' },

    // Doanh nhân / Khởi nghiệp
    '1806': { id: '1806', name: 'Doanh nhân' },
    'doanh nhân': { id: '1806', name: 'Doanh nhân' },
    'kinh doanh & khởi nghiệp': { id: '1806', name: 'Doanh nhân' },
    'entrepreneur': { id: '1806', name: 'Doanh nhân' },

    // Nhiếp ảnh gia
    '1803': { id: '1803', name: 'Nhiếp ảnh gia' },
    'nhiếp ảnh gia': { id: '1803', name: 'Nhiếp ảnh gia' },
    'photographer': { id: '1803', name: 'Nhiếp ảnh gia' },

    // Nhạc sĩ/Ban nhạc
    '1801': { id: '1801', name: 'Nhạc sĩ/Ban nhạc' },
    'nhạc sĩ/ban nhạc': { id: '1801', name: 'Nhạc sĩ/Ban nhạc' },
    'musician/band': { id: '1801', name: 'Nhạc sĩ/Ban nhạc' },

    // Doanh nghiệp địa phương
    '1802': { id: '1802', name: 'Doanh nghiệp địa phương' },
    'doanh nghiệp địa phương': { id: '1802', name: 'Doanh nghiệp địa phương' },
    'local business': { id: '1802', name: 'Doanh nghiệp địa phương' },
  };

  /**
   * ZTTeam: Chuẩn hóa Hạng mục và lấy Facebook Category ID chính xác
   */
  ztteam_resolveFbCategory(input: string): { id?: string; name: string } {
    const trimmed = (input || '').trim();
    if (!trimmed) return { name: '' };
    const lower = trimmed.toLowerCase();
    if (this.FB_OFFICIAL_CATEGORIES[lower]) {
      return this.FB_OFFICIAL_CATEGORIES[lower];
    }
    // Nếu nhập dạng mã số ID trực tiếp
    if (/^\d+$/.test(trimmed)) {
      return { id: trimmed, name: trimmed };
    }
    return { name: trimmed };
  }

  /**
   * ZTTeam: Cập nhật Hạng mục (Category) của Fanpage và đồng bộ lên Facebook Fanpage thật
   */
  async ztteam_updatePageCategory(internalPageId: string, category: string) {
    const page = await this.prisma.ztteam_pages.findFirst({
      where: {
        OR: [
          { fb_page_id: internalPageId },
          { id: internalPageId }
        ]
      }
    });

    if (!page) {
      throw new BadRequestException('Fanpage không tồn tại');
    }

    const { id: fbCatId, name: catName } = this.ztteam_resolveFbCategory(category);
    const savedCategory = catName || category.trim();

    // 1. Cập nhật an toàn vào CSDL
    await this.prisma.ztteam_pages.update({
      where: { id: page.id },
      data: { category: savedCategory || null }
    });

    // 2. Đồng bộ trực tiếp lên Facebook Fanpage thật qua Meta Graph API
    let syncedToFb = false;
    let syncError = null;

    if (page.page_token_encrypted && fbCatId) {
      try {
        await firstValueFrom(
          this.httpService.post(
            `https://graph.facebook.com/${this.API_VERSION}/${page.fb_page_id}`,
            {
              category_list: [fbCatId],
              access_token: page.page_token_encrypted
            }
          )
        );
        syncedToFb = true;
        this.logger.log(`[Page Category] Đã đồng bộ Hạng mục "${savedCategory}" (FB ID: ${fbCatId}) lên Facebook cho Page "${page.name}".`);
      } catch (err: any) {
        syncError = err.response?.data?.error?.message || err.message;
        this.logger.warn(`[Page Category] Lỗi cập nhật lên Facebook (${syncError}). Hạng mục đã được lưu an toàn trong CSDL.`);
      }
    }

    return {
      success: true,
      pageId: page.id,
      category: savedCategory,
      fbCategoryId: fbCatId,
      syncedToFb,
      message: syncedToFb
        ? `Đã cập nhật Hạng mục "${savedCategory}" trực tiếp lên Fanpage Facebook thành công!`
        : `Đã lưu Hạng mục "${savedCategory}" vào hệ thống để AI tối ưu bộ nhận diện!`
    };
  }

  /**
   * ZTTeam: Cập nhật Hạng mục (Category) hàng loạt cho danh sách Fanpage (theo BM hoặc tích chọn)
   * Đồng thời tự động đồng bộ lên Fanpage Facebook thật qua Meta Graph API
   */
  async ztteam_bulkUpdateCategory(pageIds: string[], category: string) {
    if (!pageIds || pageIds.length === 0) {
      throw new BadRequestException('Vui lòng chọn ít nhất 1 Fanpage');
    }

    const { id: fbCatId, name: catName } = this.ztteam_resolveFbCategory(category);
    const savedCategory = catName || category.trim();

    const pages = await this.prisma.ztteam_pages.findMany({
      where: {
        OR: [
          { id: { in: pageIds } },
          { fb_page_id: { in: pageIds } }
        ]
      }
    });

    const targetIds = pages.map(p => p.id);

    // 1. Cập nhật CSDL
    await this.prisma.ztteam_pages.updateMany({
      where: { id: { in: targetIds } },
      data: { category: savedCategory || null }
    });

    this.logger.log(`[Bulk Category] Đã lưu Hạng mục "${savedCategory}" cho ${targetIds.length} Fanpage vào CSDL.`);

    // 2. Đồng bộ hàng loạt lên Facebook Fanpage thật qua Meta Graph API
    let syncedCount = 0;
    if (fbCatId) {
      for (const p of pages) {
        if (p.page_token_encrypted) {
          try {
            await firstValueFrom(
              this.httpService.post(
                `https://graph.facebook.com/${this.API_VERSION}/${p.fb_page_id}`,
                {
                  category_list: [fbCatId],
                  access_token: p.page_token_encrypted
                }
              )
            );
            syncedCount++;
          } catch (fbErr: any) {
            this.logger.warn(`[Bulk Category FB] Lỗi sync Page "${p.name}" (${p.fb_page_id}): ${fbErr.response?.data?.error?.message || fbErr.message}`);
          }
        }
      }
    }

    return {
      success: true,
      totalUpdated: targetIds.length,
      syncedToFbCount: syncedCount,
      category: savedCategory,
      message: syncedCount > 0
        ? `Đã cập nhật Hạng mục "${savedCategory}" và đồng bộ lên ${syncedCount}/${targetIds.length} Fanpage Facebook thành công!`
        : `Đã lưu Hạng mục "${savedCategory}" cho ${targetIds.length} Fanpage!`
    };
  }

  /**
   * ZTTeam: Tạo hàng loạt Avatar & Ảnh bìa cho các Fanpage chưa có hoặc cần sinh mới bằng Gemini
   */
  async ztteam_batchGenerateBranding(options: {
    limit?: number;
    overwriteExisting?: boolean;
    pageIds?: string[];
  } = {}) {
    const { limit = 68, overwriteExisting = false, pageIds } = options;

    const whereClause: any = { is_active: true };
    if (pageIds && pageIds.length > 0) {
      whereClause.OR = [
        { id: { in: pageIds } },
        { fb_page_id: { in: pageIds } }
      ];
    }

    const pages = await this.prisma.ztteam_pages.findMany({
      where: whereClause,
      orderBy: { name: 'asc' },
    });

    this.logger.log(`[Branding Batch] Bắt đầu xử lý hàng loạt cho ${pages.length} Fanpage (Limit: ${limit}, Overwrite: ${overwriteExisting})...`);

    const results: any[] = [];
    let processedCount = 0;

    for (const page of pages) {
      if (processedCount >= limit) {
        this.logger.log(`[Branding Batch] Đã đạt giới hạn số lượng (${limit} page). Dừng tiến trình.`);
        break;
      }

      const hasAvatar = !!(page as any).branding_avatar_url;
      const hasCover = !!(page as any).branding_cover_url;

      if (!overwriteExisting && hasAvatar && hasCover) {
        this.logger.log(`[Branding Batch] Page "${page.name}" đã có đầy đủ Avatar & Cover. Bỏ qua.`);
        results.push({ pageId: page.id, name: page.name, status: 'SKIPPED', message: 'Đã có đủ Avatar & Cover' });
        continue;
      }

      try {
        this.logger.log(`[Branding Batch] [${processedCount + 1}/${limit}] Đang xử lý Page "${page.name}"...`);
        let pageResult: any = null;

        if (overwriteExisting || (!hasAvatar && !hasCover)) {
          /** Tạo cả bộ Avatar và Cover */
          pageResult = await this.ztteam_generatePageBranding(page.id);
        } else if (!hasCover) {
          /** Chỉ thiếu Cover */
          pageResult = await this.ztteam_regenerateBrandingItem(page.id, 'cover');
        } else if (!hasAvatar) {
          /** Chỉ thiếu Avatar */
          pageResult = await this.ztteam_regenerateBrandingItem(page.id, 'avatar');
        }

        results.push({
          pageId: page.id,
          name: page.name,
          status: 'SUCCESS',
          result: pageResult,
        });
        processedCount++;

        /** Nghỉ 3 giây giữa các page để giữ nhịp độ an toàn cho API */
        await new Promise((resolve) => setTimeout(resolve, 3000));
      } catch (err: any) {
        const errMsg = err?.message || String(err);
        this.logger.error(`[Branding Batch] Lỗi xử lý Page "${page.name}": ${errMsg}`);
        results.push({
          pageId: page.id,
          name: page.name,
          status: 'FAILED',
          error: errMsg,
        });

        if (errMsg.includes('gemini_api_key') || errMsg.includes('API Key Google Gemini')) {
          this.logger.warn('[Branding Batch] Chưa cấu hình Gemini API Key. Dừng tiến trình an toàn.');
          break;
        }
      }
    }

    return {
      success: true,
      totalRequested: pages.length,
      totalProcessed: processedCount,
      results,
    };
  }

  /**
   * ZTTeam: Áp dụng hàng loạt Avatar & Ảnh bìa lên Facebook cho các Page đã có ảnh trong CSDL
   */
  async ztteam_batchApplyBranding(options: { pageIds?: string[]; delayMs?: number } = {}) {
    const { pageIds, delayMs = 5000 } = options;

    const whereClause: any = {
      is_active: true,
      OR: [
        { branding_avatar_url: { not: null } },
        { branding_cover_url: { not: null } },
      ],
    };

    if (pageIds && pageIds.length > 0) {
      whereClause.AND = [
        {
          OR: [
            { id: { in: pageIds } },
            { fb_page_id: { in: pageIds } }
          ]
        }
      ];
    }

    const pages = await this.prisma.ztteam_pages.findMany({
      where: whereClause,
      orderBy: { name: 'asc' },
    });

    this.logger.log(`[Batch Apply] Bắt đầu áp dụng lên Facebook cho ${pages.length} Fanpage (Delay: ${delayMs}ms)...`);

    const results: any[] = [];
    let successCount = 0;
    let failCount = 0;

    for (let i = 0; i < pages.length; i++) {
      const page = pages[i];
      const index = i + 1;
      this.logger.log(`[Batch Apply] [${index}/${pages.length}] Đang áp dụng cho Page "${page.name}"...`);

      try {
        const applyRes = await this.ztteam_applyPageBranding(page.id, {
          avatarUrl: (page as any).branding_avatar_url || undefined,
          coverUrl: (page as any).branding_cover_url || undefined,
        });

        results.push({
          pageId: page.id,
          name: page.name,
          status: 'SUCCESS',
          result: applyRes,
        });
        successCount++;
        this.logger.log(`[Batch Apply] [${index}/${pages.length}] Page "${page.name}" áp dụng thành công!`);
      } catch (err: any) {
        failCount++;
        const errMsg = err?.message || String(err);
        this.logger.error(`[Batch Apply] [${index}/${pages.length}] Lỗi áp dụng Page "${page.name}": ${errMsg}`);
        results.push({
          pageId: page.id,
          name: page.name,
          status: 'FAILED',
          error: errMsg,
        });
      }

      /** Giãn cách an toàn giữa các request gửi đến Facebook Graph API */
      if (i < pages.length - 1) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }

    return {
      success: true,
      totalRequested: pages.length,
      successCount,
      failCount,
      results,
    };
  }

  /**
   * ZTTeam: Đưa hàng loạt Fanpage vào hàng đợi tạo Ảnh bìa & Avatar bằng Muse.ai
   */
  async ztteam_queueBrandingJobs(userId: string, body: {
    scope?: 'bm' | 'selected' | 'all';
    bmName?: string;
    pageIds?: string[];
    filterMode?: 'missing_only' | 'missing_cover' | 'missing_avatar' | 'all';
    customAvatarPrompt?: string;
    customCoverPrompt?: string;
    theme?: string;
    autoApplyFacebook?: boolean;
    brandingType?: 'both' | 'avatar' | 'cover';
  }) {
    const {
      scope = 'bm',
      bmName,
      pageIds = [],
      filterMode = 'missing_only',
      customAvatarPrompt,
      customCoverPrompt,
      theme = 'history_story',
      autoApplyFacebook = true,
      brandingType = 'both',
    } = body;

    const user = await this.prisma.ztteam_users.findUnique({ where: { id: userId } });
    const isAdmin = !user || user.role === 'ADMIN';

    let whereClause: any = { is_active: true };
    if (!isAdmin) {
      whereClause.fb_account = { owner_user_id: userId };
    }

    if (scope === 'bm' && bmName) {
      whereClause.fb_account = { ...(whereClause.fb_account || {}), business_name: bmName };
    } else if (scope === 'selected' && pageIds.length > 0) {
      whereClause.OR = [
        { id: { in: pageIds } },
        { fb_page_id: { in: pageIds } }
      ];
    }

    const candidatePages = await this.prisma.ztteam_pages.findMany({
      where: whereClause,
      include: { fb_account: true, sources: true },
      orderBy: { name: 'asc' }
    });

    const filteredPages = candidatePages.filter(p => {
      const hasAvatar = !!(p as any).branding_avatar_url;
      const hasCover = !!(p as any).branding_cover_url;
      if (filterMode === 'missing_only') return !hasAvatar || !hasCover;
      if (filterMode === 'missing_cover') return !hasCover;
      if (filterMode === 'missing_avatar') return !hasAvatar;
      return true;
    });

    if (filteredPages.length === 0) {
      return {
        success: false,
        totalQueued: 0,
        message: 'Không tìm thấy Fanpage nào thỏa mãn điều kiện lọc để đưa vào hàng đợi.'
      };
    }

    const defaultAvatarPrompt = customAvatarPrompt?.trim() ||
      `Create a 1:1 square iconic profile picture avatar for a storytelling page named "{PAGE_NAME}". Theme: historical mysteries and forgotten stories. Cinematic atmospheric lighting, dramatic depth, 8k resolution, minimalist emblem style, photorealistic.`;
    
    const defaultCoverPrompt = customCoverPrompt?.trim() ||
      `Create a breathtaking cinematic 16:9 widescreen Facebook cover banner for "{PAGE_NAME}". Theme: atmospheric historical archive, ancient secrets, dramatic storytelling mood, rich textures, volumetric lighting, photorealistic masterpiece, 8k.`;

    let queuedCount = 0;
    for (const page of filteredPages) {
      const pageAvatarPrompt = defaultAvatarPrompt
        .replace(/\{PAGE_NAME\}/g, page.name)
        .replace(/\{CATEGORY\}/g, page.category || 'Story & History')
        .replace(/\{THEME\}/g, theme);

      const pageCoverPrompt = defaultCoverPrompt
        .replace(/\{PAGE_NAME\}/g, page.name)
        .replace(/\{CATEGORY\}/g, page.category || 'Story & History')
        .replace(/\{THEME\}/g, theme);

      await this.prisma.ztteam_pages.update({
        where: { id: page.id },
        data: {
          branding_status: 'PENDING',
          branding_type: brandingType,
          branding_theme: theme,
          branding_custom_avatar_prompt: pageAvatarPrompt,
          branding_custom_cover_prompt: pageCoverPrompt,
          branding_auto_apply: autoApplyFacebook,
          branding_error: null,
          branding_updated_at: new Date(),
        } as any
      });
      queuedCount++;
    }

    return {
      success: true,
      totalQueued: queuedCount,
      message: `Đã đưa ${queuedCount} Fanpage vào hàng đợi tạo nhận diện Muse thành công!`,
    };
  }

  /**
   * ZTTeam: Muse Worker lấy job tạo Avatar & Ảnh bìa tiếp theo
   * Tự động giải phóng job kẹt > 15 phút
   */
  async ztteam_getPendingBrandingJob() {
    this.lastBrandingWorkerPingAt = new Date();
    const fifteenMinutesAgo = new Date(Date.now() - 15 * 60 * 1000);
    await this.prisma.ztteam_pages.updateMany({
      where: {
        branding_status: 'PROCESSING',
        branding_updated_at: { lt: fifteenMinutesAgo }
      } as any,
      data: {
        branding_status: 'PENDING',
      } as any
    });

    const pendingJob = await this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRawUnsafe<Array<{ id: string }>>(`
        SELECT zp.id
        FROM ztteam_pages zp
        WHERE zp.is_active = true
          AND zp.branding_status = 'PENDING'
        ORDER BY zp.branding_updated_at ASC NULLS FIRST
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      `);

      if (!rows || rows.length === 0) return null;
      const chosenId = rows[0].id;

      await tx.ztteam_pages.update({
        where: { id: chosenId },
        data: {
          branding_status: 'PROCESSING',
          branding_updated_at: new Date(),
        } as any
      });

      return await tx.ztteam_pages.findUnique({
        where: { id: chosenId },
        include: { fb_account: true, sources: true }
      });
    });

    if (!pendingJob) {
      return { success: false, message: 'Không có job nhận diện nào đang chờ' };
    }

    const type = (pendingJob as any).branding_type || 'both';
    const needsAvatar = type === 'both' || type === 'avatar';
    const needsCover = type === 'both' || type === 'cover';

    return {
      success: true,
      job: {
        id: pendingJob.id,
        pageId: pendingJob.id,
        fbPageId: pendingJob.fb_page_id,
        pageFbId: pendingJob.fb_page_id,
        name: pendingJob.name,
        pageName: pendingJob.name,
        category: pendingJob.category,
        businessName: pendingJob.fb_account?.business_name,
        theme: (pendingJob as any).branding_theme || 'history_story',
        type,
        needsAvatar,
        needsCover,
        avatarPrompt: (pendingJob as any).branding_custom_avatar_prompt,
        coverPrompt: (pendingJob as any).branding_custom_cover_prompt,
        autoApply: (pendingJob as any).branding_auto_apply ?? true,
        autoApplyFacebook: (pendingJob as any).branding_auto_apply ?? true,
      }
    };
  }

  /**
   * ZTTeam: Muse Worker upload file Avatar / Cover kết quả lên hệ thống
   */
  async ztteam_attachBrandingResult(pageId: string, data: {
    avatarFile?: any;
    coverFile?: any;
    avatarUrl?: string;
    coverUrl?: string;
    error?: string;
    partial?: boolean | string;
    stage?: 'avatar' | 'cover' | 'both';
  }) {
    this.lastBrandingWorkerPingAt = new Date();
    const page = await this.prisma.ztteam_pages.findFirst({
      where: {
        OR: [{ id: pageId }, { fb_page_id: pageId }]
      }
    });

    if (!page) {
      throw new BadRequestException('Fanpage không tồn tại');
    }

    if (data.error) {
      await this.prisma.ztteam_pages.update({
        where: { id: page.id },
        data: {
          branding_status: 'FAILED',
          branding_error: data.error,
          branding_updated_at: new Date(),
        } as any
      });
      return { success: false, message: `Ghi nhận lỗi từ Muse Worker: ${data.error}` };
    }

    const isPartial = data.partial === true || data.partial === 'true';
    const updateData: any = {
      branding_status: isPartial ? 'PROCESSING' : 'COMPLETED',
      branding_error: null,
      branding_updated_at: new Date(),
    };

    let avatarLocalPath: string | undefined;
    let coverLocalPath: string | undefined;

    if (data.avatarFile) {
      updateData.branding_avatar_url = `/storage/branding/${data.avatarFile.filename}`;
      avatarLocalPath = data.avatarFile.path;
    } else if (data.avatarUrl) {
      updateData.branding_avatar_url = data.avatarUrl;
    }

    if (data.coverFile) {
      updateData.branding_cover_url = `/storage/branding/${data.coverFile.filename}`;
      coverLocalPath = data.coverFile.path;
    } else if (data.coverUrl) {
      updateData.branding_cover_url = data.coverUrl;
    }

    await this.prisma.ztteam_pages.update({
      where: { id: page.id },
      data: updateData
    });

    let appliedFacebook = false;
    let applyMessage = '';
    const shouldAutoApply = (page as any).branding_auto_apply ?? true;

    if (shouldAutoApply && !isPartial) {
      try {
        const applyRes = await this.ztteam_applyPageBranding(page.id, {
          avatarUrl: updateData.branding_avatar_url,
          avatarLocalPath,
          coverUrl: updateData.branding_cover_url,
          coverLocalPath,
        });
        appliedFacebook = true;
        applyMessage = applyRes?.message || 'Đã áp dụng thành công lên Facebook!';
      } catch (applyErr: any) {
        applyMessage = `Lỗi áp dụng lên Facebook: ${applyErr.message}`;
        this.logger.warn(`[Branding Auto-Apply] ${applyMessage}`);
        await this.prisma.ztteam_pages.update({
          where: { id: page.id },
          data: { branding_error: applyMessage } as any
        });
      }
    }

    return {
      success: true,
      pageId: page.id,
      name: page.name,
      avatarUrl: updateData.branding_avatar_url,
      coverUrl: updateData.branding_cover_url,
      appliedFacebook,
      applyMessage,
    };
  }

  /**
   * ZTTeam: Thống kê trạng thái hàng đợi Branding
   */
  async ztteam_getBrandingQueueStatus() {
    const counts = await this.prisma.ztteam_pages.groupBy({
      by: ['branding_status'],
      where: { is_active: true },
      _count: true,
    });

    let pending = 0;
    let processing = 0;
    let completed = 0;
    let failed = 0;

    for (const c of counts) {
      const status = (c as any).branding_status || 'NONE';
      if (status === 'PENDING') pending = c._count;
      else if (status === 'PROCESSING') processing = c._count;
      else if (status === 'COMPLETED') completed = c._count;
      else if (status === 'FAILED') failed = c._count;
    }

    const totalPages = await this.prisma.ztteam_pages.count({ where: { is_active: true } });
    const hasAvatarCount = await this.prisma.ztteam_pages.count({
      where: { is_active: true, branding_avatar_url: { not: null } }
    });
    const hasCoverCount = await this.prisma.ztteam_pages.count({
      where: { is_active: true, branding_cover_url: { not: null } }
    });
    const missingBothCount = await this.prisma.ztteam_pages.count({
      where: {
        is_active: true,
        branding_avatar_url: null,
        branding_cover_url: null,
      }
    });

    const isWorkerOnline = !!this.lastBrandingWorkerPingAt && (Date.now() - this.lastBrandingWorkerPingAt.getTime()) < 35000;

    return {
      success: true,
      worker: {
        online: isWorkerOnline,
        lastPingAt: this.lastBrandingWorkerPingAt,
        workerName: this.lastBrandingWorkerName || 'Branding-9245',
      },
      queue: {
        pending,
        processing,
        completed,
        failed,
        totalActiveJobs: pending + processing,
      },
      stats: {
        totalPages,
        hasAvatarCount,
        hasCoverCount,
        missingBothCount,
      }
    };
  }

  /**
   * ZTTeam: Đặt lại toàn bộ hàng đợi hoặc giải phóng các job bị kẹt
   */
  async ztteam_resetAllPendingAndProcessingBrandingJobs(options?: { resetAll?: boolean }) {
    if (options?.resetAll) {
      const res = await this.prisma.ztteam_pages.updateMany({
        where: {
          is_active: true,
          branding_status: { in: ['PENDING', 'PROCESSING', 'FAILED'] }
        } as any,
        data: {
          branding_status: 'NONE',
          branding_error: null,
          branding_updated_at: new Date()
        } as any
      });
      return { success: true, count: res.count, message: `Đã hủy và làm sạch ${res.count} Fanpage khỏi hàng đợi` };
    } else {
      const res = await this.prisma.ztteam_pages.updateMany({
        where: {
          is_active: true,
          branding_status: { in: ['PROCESSING', 'FAILED'] }
        } as any,
        data: {
          branding_status: 'PENDING',
          branding_updated_at: new Date()
        } as any
      });
      return { success: true, count: res.count, message: `Đã giải phóng ${res.count} Fanpage bị kẹt quay lại hàng đợi chờ vẽ` };
    }
  }

  /**
   * ZTTeam: Hủy bỏ hoặc Reset trạng thái hàng đợi Branding cho Page
   */
  async ztteam_resetBrandingJob(pageId: string) {
    await this.prisma.ztteam_pages.updateMany({
      where: {
        OR: [{ id: pageId }, { fb_page_id: pageId }]
      },
      data: {
        branding_status: 'NONE',
        branding_error: null,
        branding_updated_at: new Date(),
      } as any
    });
    return { success: true, message: 'Đã hủy/reset trạng thái job nhận diện cho Fanpage' };
  }

}
