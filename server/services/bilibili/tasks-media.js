/**
 * BilibiliService 子模块 - tasks/media
 * 音频、封面、纯视频下载 + 直接链接获取
 */
const fs = require('fs');
const path = require('path');
const axios = require('axios');

module.exports = {
  /**
   * 下载音频（分离音频流）
   */
  async downloadAudio(url, qn = 80, cookies = null, res) {
      return this.downloadWithQuality(url, qn, cookies, res, 'mp3');
  },

  /** 下载视频封面 */
  async downloadCover(url, res) {
      try {
          console.log('开始下载 B站封面:', { url });

          // 获取视频信息
          const videoInfo = await this.getVideoInfo(url);

          if (!videoInfo.pic) {
              throw new Error('该视频没有封面');
          }

          // 处理封面URL
          let coverUrl = videoInfo.pic;
          if (coverUrl.startsWith('//')) {
              coverUrl = 'https:' + coverUrl;
          }

          // 生成文件名
          const safeTitle = (videoInfo.title || 'cover').replace(/[<>:"/\\|?*]/g, '_').substring(0, 50);

          // 下载封面
          const response = await axios({
              method: 'GET',
              url: coverUrl,
              responseType: 'stream',
              timeout: 30000,
              headers: this.headers
          });

          // 设置响应头
          res.setHeader('Content-Type', response.headers['content-type'] || 'image/jpeg');
          if (response.headers['content-length']) {
              res.setHeader('Content-Length', response.headers['content-length']);
          }
          res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(safeTitle)}.jpg"`);

          // 流式传输
          await require('node:stream/promises').pipeline(response.data, res);

      } catch (error) {
          console.error('B站封面下载失败:', error);
          throw error;
      }
  },

  /**
   * 下载视频（无音频）
   */
  async downloadVideoOnly(url, qn = 80, cookies = null, res) {
      try {
          console.log('开始下载 B站视频（无音频）:', { url, qn, hasLogin: !!cookies });

          // 获取视频信息
          const videoInfo = await this.getVideoInfo(url, cookies);
          const bvid = videoInfo.bvid;
          const cid = videoInfo.cid;

          if (!cid) {
              throw new Error('无法获取视频 CID');
          }

          // 获取播放地址
          const playData = await this.getPlayUrl(bvid, cid, qn, cookies);

          if (!playData || !playData.dash) {
              throw new Error('无法获取视频流信息');
          }

          const { video: videos } = playData.dash;

          // 选择对应画质的视频流
          let selectedVideo = videos.find(v => v.id === qn);
          if (!selectedVideo) {
              // 如果没有精确匹配，选择最接近的
              selectedVideo = videos.reduce((prev, curr) => {
                  return Math.abs(curr.id - qn) < Math.abs(prev.id - qn) ? curr : prev;
              });
          }

          const videoUrl = selectedVideo.baseUrl || selectedVideo.base_url;

          // 生成文件名
          const timestamp = require('node:crypto').randomUUID();
          const safeTitle = (videoInfo.title || 'video').replace(/[<>:"/\\|?*]/g, '_').substring(0, 50);
          const videoFile = path.join(this.downloadDir, `${timestamp}_video.m4s`);

          // 下载视频流
          console.log('⬇️ 开始下载视频流（无音频）...');
          await this.downloadFile(videoUrl, videoFile, '视频流');

          // 发送视频文件
          const stats = fs.statSync(videoFile);
          res.setHeader('Content-Type', 'video/mp4');
          res.setHeader('Content-Length', stats.size);
          res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(safeTitle)}_video.mp4"`);

          const fileStream = fs.createReadStream(videoFile);
          fileStream.pipe(res);

          fileStream.on('end', () => {
              setTimeout(() => {
                  try { fs.unlinkSync(videoFile); } catch (e) { }
              }, 5000);
          });

      } catch (error) {
          console.error('B站视频（无音频）下载失败:', error);
          throw error;
      }
  },

  /**
   * 获取视频和音频的直接下载链接（用于浏览器直接下载）
   */
  async getDirectLinks(url, qn = 80, cookies = null) {
      try {
          const link = await require('../../helpers/videoInput').resolveInput(url);
          let videoInfo, playData;
          if (link.startsWith('https://')) {
              videoInfo = await this.getVideoInfo(link, cookies);
              playData = await this.getPlayUrl(videoInfo.bvid, videoInfo.cid, qn, cookies);
          } else {
              const bangumi = require('../bangumiService');
              const id = bangumi.extractBangumiId(link);
              const season = await bangumi.getSeasonInfo(id, cookies);
              const ep = id.type === 'ep' ? season.episodes.find(e => e.epId === id.id) : season.episodes[0];
              if (!ep) throw new Error('没有找到指定剧集');
              videoInfo = { title: ep.title || season.title, pic: ep.cover || season.cover };
              playData = await bangumi.getPlayUrl(ep.epId, ep.cid, qn, cookies);
          }
          const videos = (playData?.dash?.video || []).filter(v => v.baseUrl || v.base_url);
          const audios = (playData?.dash?.audio || []).filter(a => a.baseUrl || a.base_url);
          if (!videos.length) throw new Error('当前账号未取得可用的视频流');
          // 优先不高于所选画质的清晰度，同档优先 AVC，确保浏览器兼容性。
          videos.sort((a, b) => b.id - a.id || Number(b.codecid === 7) - Number(a.codecid === 7));
          const selectedVideo = videos.find(v => v.id <= qn) || videos[videos.length - 1];
          const selectedAudio = audios.sort((a, b) => b.bandwidth - a.bandwidth)[0];
          const videoUrl = selectedVideo.baseUrl || selectedVideo.base_url;
          const audioUrl = selectedAudio ? (selectedAudio.baseUrl || selectedAudio.base_url) : null;

          const safeTitle = (videoInfo.title || 'video').replace(/[<>:"/\\|?*]/g, '_').substring(0, 50);

          return {
              title: safeTitle,
              author: videoInfo.owner?.name,
              videoUrl: videoUrl,
              videoBackups: selectedVideo.backupUrl || selectedVideo.backup_url || [],
              audioBackups: selectedAudio?.backupUrl || selectedAudio?.backup_url || [],
              audioUrl: audioUrl,
              quality: this.getQualityName(selectedVideo.id),
              qn: selectedVideo.id,
              thumbnail: videoInfo.pic,
              // 提供直接链接需要的请求头
              headers: {
                  'Referer': 'https://www.bilibili.com/',
                  'User-Agent': this.headers['User-Agent']
              }
          };
      } catch (error) {
          throw new Error(`获取直接链接失败: ${error.message}`);
      }
  }
};
