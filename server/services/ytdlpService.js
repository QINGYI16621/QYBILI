const { exec, execFile, spawn } = require('child_process');
const { promisify } = require('util');
const path = require('path');
const fs = require('fs');
const os = require('os');

const execAsync = promisify(exec);
const runFile = promisify(execFile);

/**
 * yt-dlp 服务
 * 提供基于 yt-dlp 的视频下载功能
 */
class YtdlpService {
    constructor() {
        this.downloadDir = path.join(os.tmpdir(), 'ytdlp-downloads');
        this.ensureDownloadDir();

        // 缓存 yt-dlp 可用性状态
        this.ytdlpAvailable = null;
        this.ytdlpCommand = null;
        this.ffmpegAvailable = null;
    }

    /**
     * 将 Cookie 字符串写入临时 Netscape 格式文件，返回路径
     */
    buildCookieFile(cookieStr) {
        if (!cookieStr) return null;
        try {
            const tmpPath = path.join(this.downloadDir, `cookies_${Date.now()}.txt`);
            const lines = [
                '# Netscape HTTP Cookie File',
                '# This file is generated automatically.',
            ];
            const pairs = cookieStr.split(';').map(s => s.trim()).filter(Boolean);
            pairs.forEach(pair => {
                const eq = pair.indexOf('=');
                if (eq > 0) {
                    const name = pair.slice(0, eq).trim();
                    const val = pair.slice(eq + 1).trim();
                    // domain, include_subdomains, path, secure, expiry, name, value
                    lines.push(`.bilibili.com\tTRUE\t/\tFALSE\t0\t${name}\t${val}`);
                }
            });
            fs.writeFileSync(tmpPath, lines.join('\n'), 'utf8');
            return tmpPath;
        } catch (e) {
            console.warn('写入 Cookie 文件失败:', e.message);
            return null;
        }
    }

    /**
     * 确保下载目录存在
     */
    ensureDownloadDir() {
        if (!fs.existsSync(this.downloadDir)) {
            fs.mkdirSync(this.downloadDir, { recursive: true });
        }
    }

    /**
     * 检查 yt-dlp 是否可用
     */
    async checkAvailable() {
        // 如果已检查过，返回缓存结果
        if (this.ytdlpAvailable !== null) {
            return {
                available: this.ytdlpAvailable,
                command: this.ytdlpCommand,
                version: this.ytdlpVersion,
                ffmpegAvailable: this.ffmpegAvailable
            };
        }

        try {
            await runFile('ffmpeg', ['-version'], { timeout: 5000, windowsHide: true });
            this.ffmpegAvailable = true;
        } catch { this.ffmpegAvailable = false; }

        const commands = ['yt-dlp', 'youtube-dl'];

        for (const cmd of commands) {
            try {
                const { stdout } = await execAsync(`${cmd} --version`, { timeout: 10000 });
                this.ytdlpAvailable = true;
                this.ytdlpCommand = cmd;
                this.ytdlpVersion = stdout.trim();

                return {
                    available: true,
                    version: stdout.trim(),
                    command: cmd,
                    ffmpegAvailable: this.ffmpegAvailable
                };
            } catch (error) {
                // 继续尝试下一个命令
            }
        }

        this.ytdlpAvailable = false;
        return {
            available: false,
            ffmpegAvailable: this.ffmpegAvailable,
            error: 'yt-dlp 或 youtube-dl 未安装'
        };
    }

    /**
     * 获取视频信息（支持自定义 Header / Cookie 以绕过 412）
     * @param {string} url
     * @param {object} opts { headers: {k:v}, cookie: string }
     */
    async getVideoInfo(url, opts = {}) {
        const check = await this.checkAvailable();
        if (!check.available) {
            throw new Error('yt-dlp 不可用');
        }

        // 默认请求头（可被 opts.headers 覆盖）
        const defaultHeaders = {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Edg/120.0.0.0',
            'Referer': 'https://www.bilibili.com/',
            'Origin': 'https://www.bilibili.com',
            'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.7',
            'Accept': '*/*',
            'Sec-Fetch-Mode': 'navigate',
            'Sec-Fetch-Site': 'same-origin'
        };
        const headers = { ...defaultHeaders, ...(opts.headers || {}) };
        const cookie = opts.cookie;
        const cookieFile = cookie ? this.buildCookieFile(cookie) : null;

        // 构建参数
        const args = ['--ignore-config', '--dump-json', '--no-playlist'];
        // 显式设置 UA / Referer
        if (headers['Referer']) args.push('--referer', headers['Referer']);
        if (headers['User-Agent']) args.push('--user-agent', headers['User-Agent']);
        Object.entries(headers).forEach(([k, v]) => {
            if (v) args.push('--add-header', `${k}:${v}`);
        });
        if (cookieFile) {
            args.push('--cookies', cookieFile);
        } else if (cookie) {
            args.push('--add-header', `Cookie:${cookie}`);
        }
        args.push('--', url);
        try {
            const { stdout } = await runFile(check.command, args, {
                windowsHide: true,
                timeout: 60000,
                maxBuffer: 10 * 1024 * 1024
            });
            return JSON.parse(stdout);
        } catch (error) {
            throw new Error('获取视频信息失败，请检查链接或稍后重试');
        } finally {
            // 清理临时 cookie 文件
            if (cookieFile) {
                try { fs.unlinkSync(cookieFile) } catch {}
            }
        }
    }

    /**
     * 读取公开投稿列表，作为主接口暂不可用时的备选。
     */
    async getBilibiliUserVideos(uid) {
        if (!/^[1-9]\d{0,18}$/.test(uid)) throw new Error('UID 格式错误');
        const check = await this.checkAvailable();
        if (!check.available) throw new Error('未安装 yt-dlp');
        const args = [
            '--ignore-config', '--flat-playlist', '--playlist-end', '200', '--dump-single-json',
            '--', 'https://space.bilibili.com/' + uid + '/video'
        ];
        const { stdout } = await runFile(check.command, args, {
            windowsHide: true, timeout: 60000, maxBuffer: 16 * 1024 * 1024
        });
        const playlist = JSON.parse(stdout);
        const videos = [];
        for (const item of playlist.entries || []) {
            const bvid = (item?.url || item?.webpage_url || item?.id || '').match(/BV[a-zA-Z0-9]{10}/)?.[0];
            if (!bvid) continue;
            videos.push({
                bvid, url: 'https://www.bilibili.com/video/' + bvid,
                title: item.title || bvid, author: item.uploader || playlist.uploader || '',
                thumbnail: item.thumbnail || item.thumbnails?.[0]?.url || '',
                duration: this.formatDuration(item.duration), views: item.view_count, platform: '哔哩哔哩'
            });
        }
        return { success: true, total: videos.length, videos };
    }

    async getFormats(url) {
        const info = await this.getVideoInfo(url);
        return info.formats || [];
    }

    /**
     * 流式下载视频
     */
    async downloadVideoStream(url, format = 'best', res) {
        const check = await this.checkAvailable();
        if (!check.available) {
            throw new Error('yt-dlp 不可用，请联系管理员安装');
        }

        try {
            // 先获取视频信息
            const info = await this.getVideoInfo(url);
            const safeTitle = (info.title || 'video').replace(/[<>:"/\\|?*]/g, '_').substring(0, 50);

            // 设置响应头
            res.setHeader('Content-Type', 'video/mp4');
            res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(safeTitle)}.mp4"`);

            // 构建下载命令
            let formatOption = format;
            if (format === 'best') {
                formatOption = 'bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best';
            }

            const args = [
                '-f', formatOption,
                '--merge-output-format', 'mp4',
                '-o', '-', // 输出到 stdout
                '--', url
            ];

            const ytdlp = spawn(check.command, args, {
                stdio: ['ignore', 'pipe', 'pipe']
            });

            ytdlp.stdout.pipe(res);

            ytdlp.stderr.on('data', (data) => {
                console.log('yt-dlp:', data.toString());
            });

            ytdlp.on('error', (error) => {
                console.error('yt-dlp 执行错误:', error);
                if (!res.headersSent) {
                    res.status(500).json({ success: false, error: error.message });
                }
            });

            ytdlp.on('close', (code) => {
                if (code !== 0) {
                    console.error(`yt-dlp 退出码: ${code}`);
                }
            });

        } catch (error) {
            throw new Error(`下载失败: ${error.message}`);
        }
    }

    /**
     * 下载视频到文件
     */
    async downloadToFile(url, outputPath, format = 'best') {
        const check = await this.checkAvailable();
        if (!check.available) {
            throw new Error('yt-dlp 不可用');
        }

        let formatOption = format;
        if (format === 'best') {
            formatOption = 'bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best';
        }

        const args = ['-f', formatOption, '--merge-output-format', 'mp4', '-o', outputPath, '--', url];
        try {
            await runFile(check.command, args, { windowsHide: true, timeout: 600000 }); // 10分钟超时
            return outputPath;
        } catch (error) {
            throw new Error(`下载失败: ${error.message}`);
        }
    }

    /**
     * 格式化时长
     */
    formatDuration(seconds) {
        if (!seconds || isNaN(seconds)) return '00:00';

        const hours = Math.floor(seconds / 3600);
        const minutes = Math.floor((seconds % 3600) / 60);
        const secs = Math.floor(seconds % 60);

        if (hours > 0) {
            return `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
        }
        return `${minutes.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
    }

    /**
     * 格式化文件大小
     */
    formatFileSize(bytes) {
        if (!bytes) return null;
        const sizes = ['B', 'KB', 'MB', 'GB'];
        const i = Math.floor(Math.log(bytes) / Math.log(1024));
        return `${(bytes / Math.pow(1024, i)).toFixed(1)} ${sizes[i]}`;
    }

    /**
     * 清理临时文件
     */
    cleanupTempFiles() {
        try {
            const files = fs.readdirSync(this.downloadDir);
            const now = Date.now();
            const maxAge = 30 * 60 * 1000; // 30分钟

            files.forEach(file => {
                const filePath = path.join(this.downloadDir, file);
                const stats = fs.statSync(filePath);
                if (now - stats.mtimeMs > maxAge) {
                    fs.unlinkSync(filePath);
                }
            });
        } catch (error) {
            console.error('清理临时文件失败:', error);
        }
    }
}

module.exports = new YtdlpService();

