import { Injectable, Logger, HttpException, HttpStatus, Inject, forwardRef } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import { PrismaService } from '../prisma/prisma.service';
import { ZTTeamFetcherService } from './fetcher.service';
import { ZTTeamWordpressService } from '../wordpress/wordpress.service';
import { ZTTeamStoryTestService } from '../story-test/story-test.service';
import { ZTTeamHookVideoService } from '../media/hook-video.service';
import { ZTTeamAIService } from '../ai/ai.service';
import { ztteam_getImagesPath, ztteam_getStorageRoot } from '../common/ztteam_storage.util';

@Injectable()
export class ZTTeamCrawlerService {
  private readonly logger = new Logger(ZTTeamCrawlerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly fetcherService: ZTTeamFetcherService,
    private readonly wordpressService: ZTTeamWordpressService,
    private readonly hookVideoService: ZTTeamHookVideoService,
    private readonly aiService: ZTTeamAIService,
    @Inject(forwardRef(() => ZTTeamStoryTestService))
    private readonly storyTestService: ZTTeamStoryTestService,
  ) {}

  /**
   * Complete automated story processing pipeline:
   * 1. Crawl clean story content via Smart Proxy (bypasses Cloudflare / geo-block)
   * 2. Use clean source original image for post featured image
   * 3. Post full story + original image (as Featured Image) to WordPress target site
   * 4. Prepare Fanpage post resource:
   *    - Attached image: Source original image
   *    - Content: TITLE VIẾT HOA + Part 1 / Hook kịch tính
   *    - First comment: Link đọc full câu chuyện trên website đích (tuỳ chọn)
   */
  async ztteam_crawlAndPublishStory(params: {
    sourceId?: string;
    sourceUrl: string;
    targetSiteId: string;
    pageId?: string;
    addLinkToComment?: boolean;
    sourceCategory?: string;
    existingImageUrl?: string;
    forceRecreate?: boolean;
    keepContentImages?: boolean;
    filterNonStories?: boolean;
  }): Promise<{
    success: boolean;
    title: string;
    wpPostId: number;
    wpPostUrl: string;
    image2kUrl: string;
    fanpageCaption: string;
    firstComment?: string;
    pageId?: string;
    imageId?: string;
  }> {
    const { sourceUrl, targetSiteId, pageId, addLinkToComment = true, sourceCategory, existingImageUrl, forceRecreate = false, keepContentImages = false, filterNonStories = true } = params;

    this.logger.log(`Starting Crawl -> 2K AI Image -> WordPress -> Fanpage pipeline for: ${sourceUrl}`);

    /** 0. PRE-FLIGHT CHECK: Xác thực quyền WordPress trước khi gọi AI tạo ảnh tốn phí */
    await this.wordpressService.ztteam_verifySite(targetSiteId);

    /** 1. Fetch & clean story from source URL */
    const storyData = await this.fetcherService.ztteam_fetchUrlData(sourceUrl);
    if (!storyData || !storyData.title || !storyData.content) {
      throw new HttpException('Không thể lấy nội dung câu chuyện từ link nguồn', HttpStatus.BAD_REQUEST);
    }

    const cleanContent = this.fetcherService.ztteam_cleanStoryContent(storyData.content);
    const storyTitle = this.fetcherService.ztteam_cleanCrawledTitle(storyData.title, {
      url: sourceUrl,
      siteName: storyData.siteName,
    });

    /** ZTTeam Gatekeeper: Kiểm duyệt chất lượng tiêu đề và nội dung */
    const validation = this.fetcherService.ztteam_validateStoryArticle(storyTitle, cleanContent, {
      url: sourceUrl,
      filterNonStories,
    });
    if (!validation.isValid) {
      throw new HttpException(`Nội dung không đạt tiêu chuẩn bài viết (${validation.reason})`, HttpStatus.BAD_REQUEST);
    }

    if (validation.isAmbiguous) {
      this.logger.log(`Nội dung phân vân Story vs News. Đang gọi AI xác thực chuyên sâu cho: "${storyTitle}"...`);
      const aiCheck = await this.aiService.ztteam_classifyStoryOrNews(storyTitle, cleanContent.slice(0, 1000));
      if (!aiCheck.isStory) {
        this.logger.warn(`AI xác định bài viết KHÔNG PHẢI STORY: "${storyTitle}" (Lý do: ${aiCheck.reason})`);
        throw new HttpException(`Nội dung không đạt tiêu chuẩn bài viết ([KHÔNG PHẢI STORY] AI phân tích: ${aiCheck.reason})`, HttpStatus.BAD_REQUEST);
      }
      this.logger.log(`AI xác nhận là Story hợp lệ: "${storyTitle}" (${aiCheck.reason})`);
    }

    /** 1.1 Tải và lưu trữ ảnh gốc từ website nguồn vào ổ cứng VPS làm bản dự phòng an toàn */
    let sourceBackupImageUrl: string | null = null;
    let sourceBackupLocalPath: string | null = null;
    const rawCandidateImage = storyData.image || (storyData.images && storyData.images.length > 0 ? storyData.images[0] : null);

    if (rawCandidateImage) {
      try {
        const savedSource = await this.fetcherService.ztteam_downloadAndSaveSourceImage(rawCandidateImage, storyTitle);
        sourceBackupImageUrl = savedSource.storageUrl;
        sourceBackupLocalPath = savedSource.localPath;
      } catch (backupErr: any) {
        this.logger.warn(`Không thể tải ảnh gốc dự phòng (${rawCandidateImage}): ${backupErr.message}`);
      }
    }

    /** 2. Xử lý ảnh bài viết: Sử dụng 100% ảnh gốc của bài viết cào về (source_original) */
    let image2kUrl = existingImageUrl || '';
    let imageLocalPath = '';
    let currentTemplateId = 'source_original';

    if (!image2kUrl && !forceRecreate) {
      /** Kiểm tra nếu bài viết này đã từng tạo ảnh trong hệ thống trước đó */
      const existingImgRecord = await this.prisma.ztteam_images.findFirst({
        where: {
          wp_post_title: storyTitle,
          image_url: { not: null }
        },
        select: { image_url: true, template_id: true }
      });
      if (existingImgRecord && existingImgRecord.image_url) {
        image2kUrl = existingImgRecord.image_url;
        currentTemplateId = existingImgRecord.template_id || 'source_original';
      }
    }

    if (!image2kUrl || forceRecreate) {
      if (sourceBackupImageUrl && sourceBackupLocalPath && fs.existsSync(sourceBackupLocalPath)) {
        image2kUrl = sourceBackupImageUrl;
        imageLocalPath = sourceBackupLocalPath;
        currentTemplateId = 'source_original';
        this.logger.log(`Sử dụng trực tiếp ảnh gốc bài viết cào về: ${image2kUrl}`);
      } else if (sourceBackupImageUrl) {
        image2kUrl = sourceBackupImageUrl;
        currentTemplateId = 'source_original';
        this.logger.log(`Sử dụng trực tiếp ảnh gốc bài viết: ${image2kUrl}`);
      } else {
        /** Bài viết không có ảnh gốc dự phòng */
        throw new Error('[KHÔNG ĐỦ ĐIỀU KIỆN] Bài viết không có ảnh gốc bài viết, không đủ điều kiện xuất bản.');
      }
    } else {
      this.logger.log(`Tái sử dụng ảnh bài viết đã có: ${image2kUrl}`);
      if (image2kUrl.startsWith('/storage/')) {
        imageLocalPath = path.join(ztteam_getStorageRoot(), image2kUrl.replace('/storage/', ''));
      }
    }

    /** 3. Post to WordPress Target Site with 2K image as Featured Media */
    const contentForWp = (keepContentImages && storyData.cleanHtmlWithImages)
      ? storyData.cleanHtmlWithImages
      : cleanContent;

    const wpResult = await this.wordpressService.ztteam_createPost(targetSiteId, {
      title: storyTitle,
      content: contentForWp,
      excerpt: cleanContent.substring(0, 200) + '...',
      categories: sourceCategory ? [Number(sourceCategory)] : undefined,
      imageUrl: image2kUrl,
    });

    this.logger.log(`Posted to WordPress: ID=${wpResult.id}, URL=${wpResult.url}`);

    /** 4. Prepare Fanpage Resource: Natural Story Caption + Part 1 Hook + Part 2 cho comment */
    const { part1, part2 } = this.fetcherService.ztteam_extractStoryParts(cleanContent, 620, 680);

    /** 5. Determine Target Fanpage (Exclusive 1 Post per Fanpage across same Source & Category) */
    const targetPages: any[] = [];

    /** ZTTeam: Kiểm tra xem Website WordPress đích có đang bật Chế độ Đăng Thủ Công không */
    const targetSiteConfig = await this.prisma.ztteam_target_sites.findUnique({
      where: { id: targetSiteId },
      select: { is_manual: true }
    });

    if (targetSiteConfig?.is_manual) {
      this.logger.log(`Target Site #${targetSiteId} được cấu hình [CHẾ ĐỘ ĐĂNG THỦ CÔNG]. Chuyển thẳng bài viết vào Kho Đăng Thủ Công độc lập.`);
    } else if (pageId) {
      const p = await this.prisma.ztteam_pages.findUnique({ where: { id: pageId } });
      if (p) targetPages.push(p);
    } else {
      /** Find candidate active pages sharing this target site & category */
      let candidatePages: any[] = [];

      if (sourceCategory) {
        /** Specific Category Source: Match pages configured for this category OR pages accepting all categories */
        const linkedSources = await this.prisma.ztteam_page_sources.findMany({
          where: {
            target_site_id: targetSiteId,
            is_active: true,
            OR: [
              { target_category_id: null },
              { target_category_id: '' },
              { target_category_id: String(sourceCategory) }
            ],
          },
          include: { page: true },
        });
        for (const ls of linkedSources) {
          if (ls.page && ls.page.is_active && !candidatePages.some(tp => tp.id === ls.page.id)) {
            candidatePages.push(ls.page);
          }
        }
      } else {
        /** General Source (sourceCategory is empty/undefined):
         * All active pages linked to this target site can receive articles!
         */
        const linkedSources = await this.prisma.ztteam_page_sources.findMany({
          where: {
            target_site_id: targetSiteId,
            is_active: true,
          },
          include: { page: true },
        });
        for (const ls of linkedSources) {
          if (ls.page && ls.page.is_active && !candidatePages.some(tp => tp.id === ls.page.id)) {
            candidatePages.push(ls.page);
          }
        }
      }

      /** Check which pages have ALREADY posted or queued this WP post */
      const existingAssignments = await this.prisma.ztteam_images.findMany({
        where: { wp_post_id: wpResult.id.toString() },
        select: { page_id: true }
      });
      const usedPageIds = new Set(existingAssignments.map(a => a.page_id));

      const existingHistory = await this.prisma.ztteam_image_history.findMany({
        where: { wp_post_id: wpResult.id.toString() },
        select: { page_id: true }
      });
      existingHistory.forEach(h => usedPageIds.add(h.page_id));

      /** Filter candidate pages that haven't received this post yet */
      const eligiblePages = candidatePages.filter(p => !usedPageIds.has(p.id));

      if (eligiblePages.length > 0) {
        /** Queue-Balanced Selection: Luôn ưu tiên Fanpage đang có số bài chờ đăng (is_posted = false) nhỏ nhất (0 -> 1 -> 2 -> ...) */
        let chosenPage = eligiblePages[0];
        let minQueued = 0;
        let maxQueued = 0;

        if (eligiblePages.length > 1) {
          const eligibleIds = eligiblePages.map((p) => p.id);
          const pendingStatuses = ['QUEUED', 'RENDERING', 'COMPLETED'];

          const [pendingImageGroups, pendingReelGroups, lastAssignedGroups] = await Promise.all([
            this.prisma.ztteam_images.groupBy({
              by: ['page_id'],
              where: {
                page_id: { in: eligibleIds },
                is_posted: false,
                status: { in: pendingStatuses },
              },
              _count: { _all: true },
            }),
            this.prisma.ztteam_reels.groupBy({
              by: ['page_id'],
              where: {
                page_id: { in: eligibleIds },
                is_posted: false,
                status: { in: pendingStatuses },
              },
              _count: { _all: true },
            }),
            this.prisma.ztteam_images.groupBy({
              by: ['page_id'],
              where: { page_id: { in: eligibleIds } },
              _max: { created_at: true },
            }),
          ]);

          const queuedCountMap = new Map<string, number>();
          for (const g of pendingImageGroups) {
            if (g.page_id) queuedCountMap.set(g.page_id, (queuedCountMap.get(g.page_id) || 0) + (g._count?._all || 0));
          }
          for (const g of pendingReelGroups) {
            if (g.page_id) queuedCountMap.set(g.page_id, (queuedCountMap.get(g.page_id) || 0) + (g._count?._all || 0));
          }

          const lastAssignedMap = new Map<string, number>();
          for (const g of lastAssignedGroups) {
            if (g.page_id && g._max?.created_at) {
              lastAssignedMap.set(g.page_id, new Date(g._max.created_at).getTime());
            }
          }

          const picked = this.ztteam_pickLowestQueuePage(eligiblePages, queuedCountMap, lastAssignedMap);
          chosenPage = picked.chosenPage;
          minQueued = picked.minQueued;
          maxQueued = picked.maxQueued;
        }

        targetPages.push(chosenPage);
        this.logger.log(
          `[Queue-Balanced] Assigned story #${wpResult.id} exclusively to Page: ${chosenPage.name} (${chosenPage.id}) [queued=${minQueued}, maxQueued=${maxQueued}]`
        );
      } else if (candidatePages.length === 0) {
        /**
         * ZTTeam: Nguồn cào này không có Fanpage nào liên kết active.
         * Tuyệt đối KHÔNG fallback tự ý gán vào Fanpage khác.
         * Để targetPages rỗng ([]) để hệ thống chuyển sang lưu vào Kho Đăng Thủ Công độc lập (page_id: null).
         */
        this.logger.log(`Nguồn cào (Target site #${targetSiteId}) không có Fanpage nào liên kết active. Tự động chuyển bài viết sang Kho Đăng Thủ Công.`);
      } else {
        this.logger.log(`Story #${wpResult.id} has already been assigned to all matching Fanpages. Skipping duplicate assignment.`);
      }
    }

    let createdImageId: string | undefined = undefined;

    for (const targetPage of targetPages) {
      /** Prepare diverse natural Caption & First Comment (anti-spam pattern variation) */
      const builtPost = this.ztteam_buildNaturalStoryPost({
        storyTitle,
        part1,
        part2,
        wpPostUrl: wpResult.url,
        addLinkToCaption: Boolean(targetPage.add_link_to_caption),
        seed: `${wpResult.id}_${targetPage.id}`,
      });
      const fanpageCaption = builtPost.fanpageCaption;
      const firstCommentText: string | null = builtPost.firstCommentText;

      let imgRecord = await this.prisma.ztteam_images.findFirst({
        where: {
          page_id: targetPage.id,
          wp_post_id: wpResult.id.toString(),
        },
      });

      const shouldAutoQueueVideo = targetPage.post_format === 'reel' || targetPage.post_format === 'mixed';

      if (imgRecord) {
        imgRecord = await this.prisma.ztteam_images.update({
          where: { id: imgRecord.id },
          data: {
            wp_post_title: storyTitle,
            wp_post_url: wpResult.url,
            template_id: currentTemplateId,
            image_url: image2kUrl,
            ai_caption: fanpageCaption,
            ai_first_comment: firstCommentText,
            comment_step: 0,
            status: 'COMPLETED',
            video_status: shouldAutoQueueVideo ? 'PENDING' : 'NONE',
            created_at: new Date(), /** Update timestamp to reflect exact recent crawl/render time */
            updated_at: new Date(),
          },
        });
      } else {
        imgRecord = await this.prisma.ztteam_images.create({
          data: {
            page_id: targetPage.id,
            wp_post_id: wpResult.id.toString(),
            wp_post_title: storyTitle,
            wp_post_url: wpResult.url,
            template_id: currentTemplateId,
            image_url: image2kUrl,
            ai_caption: fanpageCaption,
            ai_first_comment: firstCommentText,
            comment_step: 0,
            status: 'COMPLETED', /** Ready for publisher.cron to post to Facebook! */
            video_status: shouldAutoQueueVideo ? 'PENDING' : 'NONE',
          },
        });
      }
      if (!createdImageId) createdImageId = imgRecord.id;

      /** Copy image to standard storage folder so publisher.cron and manual publish can find it */
      try {
        const targetDir = ztteam_getImagesPath(imgRecord.id);
        fs.mkdirSync(targetDir, { recursive: true });
        if (imageLocalPath && fs.existsSync(imageLocalPath)) {
          fs.copyFileSync(imageLocalPath, path.join(targetDir, 'output.png'));

          await this.prisma.ztteam_images.update({
            where: { id: imgRecord.id },
            data: {
              image_url: `/storage/images/${imgRecord.id}/output.png`,
            },
          });
        }

        /** Lưu bản sao ảnh gốc trực tiếp vào thư mục bài viết để sẵn sàng chuyển đổi */
        if (sourceBackupLocalPath && fs.existsSync(sourceBackupLocalPath)) {
          fs.copyFileSync(sourceBackupLocalPath, path.join(targetDir, 'source_original.png'));
        }
      } catch (copyErr: any) {
        this.logger.warn(`Failed to copy image to standard folder: ${copyErr.message}`);
      }

      this.logger.log(`Created Fanpage ready-to-post image item: ${imgRecord.id} for Page ${targetPage.id} (${targetPage.name})`);

      /** ZTTeam: Nếu Fanpage cấu hình đăng Reel hoặc Mixed và chọn engine hook_image (mặc định), tự động render Video Hook sắc nét */
      if (shouldAutoQueueVideo) {
        const engine = (targetPage as any).video_engine || 'hook_image';
        if (engine === 'hook_image' || engine === 'text_story') {
          this.logger.log(`[Auto Video] Tự động render video ${engine} 10s cho bài viết ${imgRecord.id} (Page: ${targetPage.name})`);
          this.hookVideoService.ztteam_renderHookVideo(imgRecord.id).catch(err => {
            this.logger.error(`[Auto Video Error] ${err.message}`);
          });
        }
      }
    }

    /** ZTTeam: Trường hợp KHÔNG CÓ Fanpage nào hoạt động -> Lưu bài viết vào Kho Đăng Thủ Công độc lập (page_id = null) */
    if (targetPages.length === 0) {
      const manualBuilt = this.ztteam_buildNaturalStoryPost({
        storyTitle,
        part1,
        part2,
        wpPostUrl: wpResult.url,
        addLinkToCaption: false,
        seed: `${wpResult.id}_manual`,
      });
      const fanpageCaption = manualBuilt.fanpageCaption;
      const firstCommentText = manualBuilt.firstCommentText;

      let imgRecord = await this.prisma.ztteam_images.findFirst({
        where: {
          page_id: null,
          wp_post_id: wpResult.id.toString(),
        },
      });

      if (imgRecord) {
        imgRecord = await this.prisma.ztteam_images.update({
          where: { id: imgRecord.id },
          data: {
            wp_post_title: storyTitle,
            wp_post_url: wpResult.url,
            template_id: currentTemplateId,
            image_url: image2kUrl,
            ai_caption: fanpageCaption,
            ai_first_comment: firstCommentText,
            comment_step: 0,
            status: 'COMPLETED',
            video_status: imgRecord.video_url ? 'COMPLETED' : 'PENDING',
            created_at: new Date(),
            updated_at: new Date(),
          },
        });
      } else {
        imgRecord = await this.prisma.ztteam_images.create({
          data: {
            page_id: null,
            wp_post_id: wpResult.id.toString(),
            wp_post_title: storyTitle,
            wp_post_url: wpResult.url,
            template_id: currentTemplateId,
            image_url: image2kUrl,
            ai_caption: fanpageCaption,
            ai_first_comment: firstCommentText,
            comment_step: 0,
            status: 'COMPLETED',
            video_status: 'PENDING',
            is_posted: false,
          },
        });
      }
      if (!createdImageId) createdImageId = imgRecord.id;

      /** Copy image to standard storage folder */
      try {
        const targetDir = ztteam_getImagesPath(imgRecord.id);
        fs.mkdirSync(targetDir, { recursive: true });
        if (imageLocalPath && fs.existsSync(imageLocalPath)) {
          fs.copyFileSync(imageLocalPath, path.join(targetDir, 'output.png'));
          await this.prisma.ztteam_images.update({
            where: { id: imgRecord.id },
            data: {
              image_url: `/storage/images/${imgRecord.id}/output.png`,
            },
          });
        }
        if (sourceBackupLocalPath && fs.existsSync(sourceBackupLocalPath)) {
          fs.copyFileSync(sourceBackupLocalPath, path.join(targetDir, 'source_original.png'));
        }
      } catch (copyErr: any) {
        this.logger.warn(`Failed to copy image to standard folder: ${copyErr.message}`);
      }

      this.logger.log(`[Manual Studio] Created standalone manual post: ${imgRecord.id} (wp_post_id: ${wpResult.id}) with page_id = null`);

      /** Tự động tạo Video Hook cho bài viết Kho Thủ Công */
      this.hookVideoService.ztteam_renderHookVideo(imgRecord.id).catch(err => {
        this.logger.error(`[Manual Store Hook Video Error] ${err.message}`);
      });
    }

    /** 6. Record to crawl history for Dashboard & UI tracking */
    try {
      let source: any = null;
      if (params.sourceId) {
        source = await this.prisma.ztteam_crawl_sources.findUnique({
          where: { id: params.sourceId },
        });
      }
      if (!source) {
        source = await this.prisma.ztteam_crawl_sources.findFirst({
          where: { target_site_id: targetSiteId },
        });
      }
      if (!source) {
        source = await this.prisma.ztteam_crawl_sources.create({
          data: {
            target_site_id: targetSiteId,
            source_url: sourceUrl,
            source_category: sourceCategory || 'manual',
            frequency_cron: '0 * * * *',
            enabled: false,
            extract_rules_json: JSON.stringify({ manual: true }),
          },
        });
      }

      await this.prisma.ztteam_crawl_history.upsert({
        where: {
          source_id_url: {
            source_id: source.id,
            url: sourceUrl,
          },
        },
        update: {
          title: storyTitle,
          status: 'SUCCESS',
        },
        create: {
          source_id: source.id,
          url: sourceUrl,
          title: storyTitle,
          status: 'SUCCESS',
        },
      });
    } catch (histErr: any) {
      this.logger.warn(`Failed to save crawl history: ${histErr.message}`);
    }

    const primaryPage = targetPages[0];
    const primaryBuilt = this.ztteam_buildNaturalStoryPost({
      storyTitle,
      part1,
      part2,
      wpPostUrl: wpResult.url,
      addLinkToCaption: Boolean(primaryPage?.add_link_to_caption),
      seed: `${wpResult.id}_${primaryPage?.id || 'manual'}`,
    });

    return {
      success: true,
      title: storyTitle,
      wpPostId: wpResult.id,
      wpPostUrl: wpResult.url,
      image2kUrl,
      fanpageCaption: primaryBuilt.fanpageCaption,
      firstComment: primaryBuilt.firstCommentText,
      pageId: primaryPage?.id,
      imageId: createdImageId,
    };
  }

  /**
   * ZTTeam: Tạo Caption & Comment tự nhiên, đa dạng (chống mẫu spam trùng lặp chữ HOA + 1 CTA cứng)
   */
  private ztteam_buildNaturalStoryPost(params: {
    storyTitle: string;
    part1: string;
    part2?: string | null;
    wpPostUrl: string;
    addLinkToCaption: boolean;
    seed: string;
  }): { fanpageCaption: string; firstCommentText: string } {
    const { storyTitle, part1, part2, wpPostUrl, addLinkToCaption, seed } = params;

    let hash = 0;
    for (let i = 0; i < seed.length; i++) {
      hash = (hash * 31 + seed.charCodeAt(i)) | 0;
    }
    const idx = Math.abs(hash);

    const rawTitle = (storyTitle || '').trim();
    const readableTitle = rawTitle.length > 10 && rawTitle === rawTitle.toUpperCase()
      ? rawTitle.charAt(0).toUpperCase() + rawTitle.slice(1).toLowerCase()
      : rawTitle;

    const captionEndings = [
      'What would you have done if you were in their shoes?',
      'Wait until you see how the rest of this unfolded. Let us know your thoughts below.',
      'Honestly, I did not see that ending coming. Would you have handled it differently?',
      'Some moments change a family forever. What is your take on this?',
      'Have you ever witnessed anything like this in real life? Share your thoughts.',
      'The turning point caught everyone off guard. Drop a comment with your reaction.',
      'If this happened in your family, how would you respond?',
      'That single decision changed everything that followed.',
      'Read carefully—the real surprise comes right after this moment.',
      'Not everyone gets a second chance to set the record straight like this.',
      'Sometimes silence says more than a thousand arguments. What do you think?',
      'Would you forgive after something like this, or walk away for good?',
    ];

    const commentIntros = [
      'Here is how the rest of the story unfolded:',
      'Read the continuation below:',
      'Full story details:',
      'See what happened next here:',
      'Continue reading the rest of the story:',
      'Here is the complete account:',
    ];

    const cleanPart1 = (part1 || '').trim();
    const chosenEnding = captionEndings[idx % captionEndings.length];
    const chosenCommentIntro = commentIntros[(idx >> 2) % commentIntros.length];

    const captionParts = [readableTitle];
    if (cleanPart1) captionParts.push(cleanPart1);
    captionParts.push(chosenEnding);
    if (addLinkToCaption && wpPostUrl) {
      captionParts.push(`Read more: ${wpPostUrl}`);
    }

    const fanpageCaption = captionParts.filter(Boolean).join('\n\n');
    const firstCommentText = part2
      ? `${part2}\n\n${chosenCommentIntro}\n${wpPostUrl}`
      : `${chosenCommentIntro}\n${wpPostUrl}`;

    return { fanpageCaption, firstCommentText };
  }

  /**
   * ZTTeam: Chọn Fanpage có số bài chờ đăng nhỏ nhất (0 -> 1 -> 2 -> ...),
   * không tiếp tục đổ bài vào các Page đang tồn nhiều bài cho đến khi cả dàn bằng nhau.
   */
  public ztteam_pickLowestQueuePage<T extends { id: string }>(
    eligiblePages: T[],
    queuedCountMap: Map<string, number>,
    lastAssignedMap: Map<string, number>,
  ): { chosenPage: T; minQueued: number; maxQueued: number } {
    const ranked = eligiblePages.map((page) => ({
      page,
      queuedCount: queuedCountMap.get(page.id) ?? 0,
      lastAssignedAt: lastAssignedMap.get(page.id) ?? 0,
    }));

    ranked.sort((a, b) => {
      if (a.queuedCount !== b.queuedCount) {
        return a.queuedCount - b.queuedCount;
      }
      if (a.lastAssignedAt !== b.lastAssignedAt) {
        return a.lastAssignedAt - b.lastAssignedAt;
      }
      return a.page.id.localeCompare(b.page.id);
    });

    return {
      chosenPage: ranked[0].page,
      minQueued: ranked[0].queuedCount,
      maxQueued: ranked[ranked.length - 1].queuedCount,
    };
  }

  async ztteam_createSource(siteId: string, data: { sourceUrl: string; sourceCategory: string; frequencyCron: string; addLinkToComment?: boolean; batchSize?: number; keepContentImages?: boolean; maxScanPages?: number; filterNonStories?: boolean }) {
    try {
      const extractRules = {
        addLinkToComment: data.addLinkToComment !== undefined ? data.addLinkToComment : true,
        batchSize: data.batchSize ? Math.max(1, Math.min(20, Number(data.batchSize))) : 1,
        keepContentImages: Boolean(data.keepContentImages),
        maxScanPages: data.maxScanPages ? Math.max(1, Math.min(500, Number(data.maxScanPages))) : 50,
        filterNonStories: data.filterNonStories !== undefined ? Boolean(data.filterNonStories) : true,
      };
      return await this.prisma.ztteam_crawl_sources.create({
        data: {
          target_site_id: siteId,
          source_url: data.sourceUrl,
          source_category: data.sourceCategory,
          extract_rules_json: JSON.stringify(extractRules),
          frequency_cron: data.frequencyCron,
          enabled: true
        }
      });
    } catch (error: any) {
      this.logger.error('Failed to create crawl source', error);
      throw new HttpException('Failed to create crawl source', HttpStatus.INTERNAL_SERVER_ERROR);
    }
  }

  async ztteam_updateSource(sourceId: string, data: { sourceUrl: string; sourceCategory: string; frequencyCron: string; addLinkToComment?: boolean; batchSize?: number; keepContentImages?: boolean; maxScanPages?: number; filterNonStories?: boolean }) {
    const existing = await this.prisma.ztteam_crawl_sources.findUnique({ where: { id: sourceId } });
    let extractRules: any = {};
    try {
      extractRules = JSON.parse(existing?.extract_rules_json || '{}');
    } catch (e) {}

    /** Always clear out legacy targetPageId to ensure dynamic multi-page distribution */
    delete extractRules.targetPageId;

    if (data.addLinkToComment !== undefined) {
      extractRules.addLinkToComment = data.addLinkToComment;
    }
    if (data.batchSize !== undefined) {
      extractRules.batchSize = Math.max(1, Math.min(20, Number(data.batchSize)));
    }
    if (data.keepContentImages !== undefined) {
      extractRules.keepContentImages = Boolean(data.keepContentImages);
    }
    if (data.maxScanPages !== undefined) {
      extractRules.maxScanPages = Math.max(1, Math.min(500, Number(data.maxScanPages) || 50));
    }
    if (data.filterNonStories !== undefined) {
      extractRules.filterNonStories = Boolean(data.filterNonStories);
    }

    return this.prisma.ztteam_crawl_sources.update({
      where: { id: sourceId },
      data: {
        source_url: data.sourceUrl,
        source_category: data.sourceCategory,
        frequency_cron: data.frequencyCron,
        extract_rules_json: JSON.stringify(extractRules),
      }
    });
  }

  async ztteam_getSources(siteId: string) {
    const sources = await this.prisma.ztteam_crawl_sources.findMany({
      where: { target_site_id: siteId },
      orderBy: { created_at: 'desc' },
      include: {
        history: {
          orderBy: { created_at: 'desc' },
          take: 1
        }
      }
    });

    return sources.map((source: any) => {
      const lastCrawl = source.history && source.history.length > 0 ? source.history[0].created_at : null;
      let nextCrawl = null;
      
      if (source.enabled) {
        let intervalMs = 1 * 60 * 60 * 1000;
        switch (source.frequency_cron) {
          case '0 */5 * * * *': intervalMs = 5 * 60 * 1000; break;
          case '0 */15 * * * *': intervalMs = 15 * 60 * 1000; break;
          case '0 */30 * * * *': intervalMs = 30 * 60 * 1000; break;
          case '0 */1 * * *': intervalMs = 1 * 60 * 60 * 1000; break;
          case '0 */2 * * *': intervalMs = 2 * 60 * 60 * 1000; break;
          case '0 */3 * * *': intervalMs = 3 * 60 * 60 * 1000; break;
          case '0 */6 * * *': intervalMs = 6 * 60 * 60 * 1000; break;
          case '0 */12 * * *': intervalMs = 12 * 60 * 60 * 1000; break;
          case '0 0 * * *': intervalMs = 24 * 60 * 60 * 1000; break;
        }
        
        if (lastCrawl) {
          nextCrawl = new Date(new Date(lastCrawl).getTime() + intervalMs);
        } else {
          nextCrawl = new Date();
        }
      }

      const { history, ...rest } = source;
      return {
        ...rest,
        last_crawled_at: lastCrawl,
        next_crawl_at: nextCrawl
      };
    });
  }

  async ztteam_deleteSource(sourceId: string) {
    return this.prisma.ztteam_crawl_sources.delete({
      where: { id: sourceId }
    });
  }

  async ztteam_toggleSource(sourceId: string, enabled: boolean) {
    return this.prisma.ztteam_crawl_sources.update({
      where: { id: sourceId },
      data: { enabled }
    });
  }

  async ztteam_getHistory(sourceId: string, limit = 50) {
    return this.prisma.ztteam_crawl_history.findMany({
      where: { 
        source_id: sourceId,
        url: { not: 'SYNC_CHECK' }
      },
      orderBy: { created_at: 'desc' },
      take: limit
    });
  }

  async ztteam_deleteHistory(sourceId: string) {
    await this.prisma.ztteam_crawl_history.deleteMany({
      where: { source_id: sourceId }
    });
    return { success: true };
  }
}
