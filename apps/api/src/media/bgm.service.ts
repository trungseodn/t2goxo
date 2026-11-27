import { Injectable, Logger, BadRequestException, NotFoundException } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import { ztteam_getBgmPath } from '../common/ztteam_storage.util';

export interface ZTTeamBgmItem {
  id: string;
  filename: string;
  name: string;
  url: string;
  size_bytes: number;
  size_formatted: string;
  created_at: string;
}

@Injectable()
export class ZTTeamBgmService {
  private readonly logger = new Logger('ZTTeamBgmService');
  private lastRandomBgmFilename: string | null = null;
  private static readonly AUDIO_EXTS = ['.mp3', '.m4a', '.wav', '.aac', '.ogg', '.mp4'];
  private static readonly LEGACY_RANDOM_EXCLUDED = new Set([
    'emotional_story.mp3',
    'mystery_deep.mp3',
    'suspense_dramatic.mp3',
    'kiss_of_spring.mp3',
  ]);

  /**
   * ZTTeam: Lấy danh sách tất cả file âm thanh trong thư viện BGM
   */
  async ztteam_getBgmList(): Promise<ZTTeamBgmItem[]> {
    const bgmDir = ztteam_getBgmPath();
    if (!fs.existsSync(bgmDir)) {
      fs.mkdirSync(bgmDir, { recursive: true });
      return [];
    }

    const files = fs.readdirSync(bgmDir);
    const audioExts = ZTTeamBgmService.AUDIO_EXTS;

    const items: ZTTeamBgmItem[] = [];

    for (const filename of files) {
      const ext = path.extname(filename).toLowerCase();
      if (!audioExts.includes(ext)) continue;

      const fullPath = path.join(bgmDir, filename);
      try {
        const stat = fs.statSync(fullPath);
        const nameWithoutExt = path.basename(filename, ext).replace(/[_-]/g, ' ');
        const formattedName = nameWithoutExt
          .split(' ')
          .map(w => w.charAt(0).toUpperCase() + w.slice(1))
          .join(' ');

        items.push({
          id: filename,
          filename,
          name: formattedName,
          url: `/storage/bgm/${filename}`,
          size_bytes: stat.size,
          size_formatted: (stat.size / (1024 * 1024)).toFixed(2) + ' MB',
          created_at: stat.birthtime ? stat.birthtime.toISOString() : new Date().toISOString(),
        });
      } catch (e) {
        /** Bỏ qua nếu lỗi đọc file */
      }
    }

    /** Ưu tiên kiss_of_spring.mp4 lên đầu nếu có */
    items.sort((a, b) => {
      if (a.filename === 'kiss_of_spring.mp4') return -1;
      if (b.filename === 'kiss_of_spring.mp4') return 1;
      return a.name.localeCompare(b.name);
    });

    return items;
  }

  /**
   * ZTTeam: Tải file âm thanh mới lên thư viện BGM
   */
  async ztteam_saveBgmFile(file: any): Promise<ZTTeamBgmItem> {
    if (!file) {
      throw new BadRequestException('Vui lòng chọn file âm thanh để tải lên');
    }

    const audioExts = ZTTeamBgmService.AUDIO_EXTS;
    const originalExt = path.extname(file.originalname).toLowerCase();

    if (!audioExts.includes(originalExt)) {
      throw new BadRequestException(`Định dạng file không hỗ trợ: ${originalExt}. Chỉ chấp nhận MP3, M4A, WAV, AAC, MP4.`);
    }

    const bgmDir = ztteam_getBgmPath();
    if (!fs.existsSync(bgmDir)) {
      fs.mkdirSync(bgmDir, { recursive: true });
    }

    /** Chuẩn hóa tên file an toàn */
    const baseName = path.basename(file.originalname, originalExt)
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '_')
      .replace(/_+/g, '_')
      .substring(0, 50);

    const safeFilename = `${baseName}_${Date.now()}${originalExt}`;
    const targetPath = path.join(bgmDir, safeFilename);

    fs.copyFileSync(file.path, targetPath);

    /** Xóa file tạm của multer */
    try {
      if (fs.existsSync(file.path)) {
        fs.unlinkSync(file.path);
      }
    } catch (e) {
      /** Bỏ qua */
    }

    const stat = fs.statSync(targetPath);
    this.logger.log(`Uploaded BGM file: ${safeFilename} (${(stat.size / 1024 / 1024).toFixed(2)} MB)`);

    return {
      id: safeFilename,
      filename: safeFilename,
      name: baseName.replace(/_/g, ' '),
      url: `/storage/bgm/${safeFilename}`,
      size_bytes: stat.size,
      size_formatted: (stat.size / (1024 * 1024)).toFixed(2) + ' MB',
      created_at: new Date().toISOString(),
    };
  }

  /**
   * ZTTeam: Xóa file âm thanh khỏi thư viện BGM
   */
  async ztteam_deleteBgmFile(filename: string): Promise<boolean> {
    const bgmDir = ztteam_getBgmPath();
    const targetPath = path.join(bgmDir, path.basename(filename));

    if (!fs.existsSync(targetPath)) {
      throw new NotFoundException(`Không tìm thấy file âm thanh: ${filename}`);
    }

    fs.unlinkSync(targetPath);
    this.logger.log(`Deleted BGM file: ${filename}`);
    return true;
  }

  /**
   * ZTTeam: Lấy đường dẫn file BGM tuyệt đối để render video.
   * Nếu không chỉ định file cụ thể, chọn ngẫu nhiên (random) trên toàn bộ thư viện nhạc khả dụng
   * (bao gồm cả các bản nhạc mặc định và nhạc người dùng tự tải lên), tránh lặp lại 2 lần liên tiếp.
   */
  ztteam_resolveBgmPath(preferredFilename?: string | null): string {
    const bgmDir = ztteam_getBgmPath();
    const audioExts = ZTTeamBgmService.AUDIO_EXTS;

    /** 1. Nếu có file chỉ định và tồn tại */
    if (preferredFilename) {
      const p = path.join(bgmDir, path.basename(preferredFilename));
      if (fs.existsSync(p)) return p;
    }

    /** 2. Lấy ngẫu nhiên trong toàn bộ thư mục storage/bgm (loại trừ file cũ lỗi âm lượng nhỏ / trùng) */
    if (fs.existsSync(bgmDir)) {
      const allFiles = fs.readdirSync(bgmDir).filter(f => audioExts.includes(path.extname(f).toLowerCase()));
      const curatedPool = allFiles.filter(f => !ZTTeamBgmService.LEGACY_RANDOM_EXCLUDED.has(f));
      const basePool = curatedPool.length > 0 ? curatedPool : allFiles;

      if (basePool.length > 0) {
        const nonRepeatingPool =
          basePool.length > 1 && this.lastRandomBgmFilename
            ? basePool.filter(f => f !== this.lastRandomBgmFilename)
            : basePool;
        const pool = nonRepeatingPool.length > 0 ? nonRepeatingPool : basePool;
        const chosen = pool[Math.floor(Math.random() * pool.length)];
        this.lastRandomBgmFilename = chosen;
        return path.join(bgmDir, chosen);
      }
    }

    /** 3. Fallback về assets/bgm nếu storage chưa có */
    const assetsBgmDir = path.join(process.cwd(), 'assets', 'bgm');
    if (fs.existsSync(assetsBgmDir)) {
      const assetFiles = fs.readdirSync(assetsBgmDir).filter(f => audioExts.includes(path.extname(f).toLowerCase()));
      if (assetFiles.length > 0) {
        const chosen = assetFiles[Math.floor(Math.random() * assetFiles.length)];
        this.lastRandomBgmFilename = chosen;
        return path.join(assetsBgmDir, chosen);
      }
    }

    throw new Error('Không tìm thấy bản nhạc nền BGM nào trong hệ thống');
  }
}
