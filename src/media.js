import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ffmpegPath from 'ffmpeg-static';
import sharp from 'sharp';
import { pipeline, env as transformersEnv } from '@huggingface/transformers';

/**
 * Convert arbitrary audio buffer (OGG/Opus, MP4, M4A, MP3) into 16kHz mono Float32Array PCM
 * using bundled ffmpeg-static (zero manual ffmpeg install required on Windows/macOS/Linux).
 */
export function decodeAudioToFloat32Pcm(audioBuffer) {
  return new Promise((resolve, reject) => {
    if (!ffmpegPath) {
      return reject(new Error('ffmpeg-static binary path not found.'));
    }

    const args = [
      '-hide_banner',
      '-loglevel', 'error',
      '-i', 'pipe:0',
      '-ac', '1',
      '-ar', '16000',
      '-f', 'f32le',
      'pipe:1',
    ];

    const proc = spawn(ffmpegPath, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const stdoutChunks = [];
    const stderrChunks = [];

    proc.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
    proc.stderr.on('data', (chunk) => stderrChunks.push(chunk));

    proc.on('error', (err) => reject(err));
    proc.on('close', (code) => {
      if (code !== 0) {
        const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
        return reject(new Error(`ffmpeg exited with code ${code}: ${stderr || 'unknown error'}`));
      }
      const raw = Buffer.concat(stdoutChunks);
      if (raw.byteLength < 4) {
        return reject(new Error('Decoded audio stream was empty.'));
      }
      const sampleCount = Math.floor(raw.byteLength / 4);
      const aligned = raw.subarray(0, sampleCount * 4);
      const float32 = new Float32Array(
        aligned.buffer,
        aligned.byteOffset,
        sampleCount
      );
      // Copy into a standalone Float32Array to detach from Node Buffer pool
      resolve(new Float32Array(float32));
    });

    proc.stdin.on('error', () => {
      // Ignore EPIPE if ffmpeg exits early
    });
    proc.stdin.end(audioBuffer);
  });
}

function runFfmpegExtractFrame(inputPath, outputPath, seekSec = 0, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    if (!ffmpegPath) {
      return reject(new Error('ffmpeg-static binary path not found.'));
    }
    const args = [
      '-hide_banner',
      '-loglevel', 'error',
      ...(seekSec > 0 ? ['-ss', seekSec.toFixed(2)] : []),
      '-i', inputPath,
      '-frames:v', '1',
      '-q:v', '4',
      '-y',
      outputPath,
    ];
    const proc = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    const stderrChunks = [];
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill('SIGKILL');
      } catch {
        // Ignore kill error
      }
      reject(new Error('ffmpeg frame extraction timed out'));
    }, timeoutMs);

    proc.stderr.on('data', (c) => stderrChunks.push(c));
    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) return;
      if (code !== 0 || !fs.existsSync(outputPath)) {
        const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
        return reject(new Error(stderr || `ffmpeg exited with code ${code}`));
      }
      resolve(outputPath);
    });
  });
}

export class MediaProcessor {
  constructor({ config, dataDir, logger }) {
    this.config = config;
    this.logger = logger;
    this.modelsDir = path.join(dataDir, 'models');
    this._whisperPipelinePromise = null;
    this._whisperQueue = Promise.resolve();
    fs.mkdirSync(this.modelsDir, { recursive: true });
    transformersEnv.cacheDir = this.modelsDir;
  }

  /**
   * Downscale an image buffer to fit within maxImageDimension (default 1024px)
   * and return a JPEG base64 data URI suitable for OpenAI-compatible vision APIs.
   */
  async prepareImageDataUrl(imageBuffer, { maxDimOverride = null } = {}) {
    if (!imageBuffer || imageBuffer.length === 0) return null;
    const configuredMax = Math.max(256, Number(this.config.media.maxImageDimension) || 1024);
    const maxDim = maxDimOverride ? Math.min(configuredMax, Math.max(256, Number(maxDimOverride))) : configuredMax;
    const quality = Math.min(95, Math.max(40, Number(this.config.media.imageQuality) || 82));

    try {
      const processed = await sharp(imageBuffer)
        .rotate()
        .resize({
          width: maxDim,
          height: maxDim,
          fit: 'inside',
          withoutEnlargement: true,
        })
        .jpeg({ quality, mozjpeg: true })
        .toBuffer();

      return `data:image/jpeg;base64,${processed.toString('base64')}`;
    } catch (err) {
      this.logger?.warn(`Image resize failed, falling back to original JPEG bytes: ${err.message}`);
      return `data:image/jpeg;base64,${Buffer.from(imageBuffer).toString('base64')}`;
    }
  }

  /**
   * Convert a WhatsApp sticker (static or animated WebP) into a white-backed JPEG data URI
   * so transparent stickers and dark meme text are clearly readable by local vision models.
   */
  async prepareStickerDataUrl(stickerBuffer) {
    if (!stickerBuffer || stickerBuffer.length === 0) return null;
    const quality = Math.min(95, Math.max(40, Number(this.config.media.imageQuality) || 82));
    try {
      const processed = await sharp(stickerBuffer, { animated: false, page: 0 })
        .flatten({ background: { r: 255, g: 255, b: 255 } })
        .resize({
          width: 512,
          height: 512,
          fit: 'inside',
          withoutEnlargement: true,
        })
        .jpeg({ quality, mozjpeg: true })
        .toBuffer();

      return `data:image/jpeg;base64,${processed.toString('base64')}`;
    } catch (err) {
      this.logger?.warn(`Sticker conversion failed: ${err.message}`);
      return null;
    }
  }

  /**
   * Convert an embedded Baileys jpegThumbnail (Buffer / Uint8Array / base64 string) into a JPEG data URI.
   */
  async prepareThumbnailDataUrl(thumbnail) {
    if (!thumbnail) return null;
    try {
      const buf = Buffer.isBuffer(thumbnail)
        ? thumbnail
        : thumbnail instanceof Uint8Array
          ? Buffer.from(thumbnail)
          : typeof thumbnail === 'string'
            ? Buffer.from(thumbnail, 'base64')
            : null;
      if (!buf || buf.length < 32) return null;
      return `data:image/jpeg;base64,${buf.toString('base64')}`;
    } catch {
      return null;
    }
  }

  /**
   * Extract up to maxFrames (default 3) representative JPEG frames from a video/GIF buffer
   * using bundled ffmpeg-static, then resize each frame for the vision model.
   * Returns an array of JPEG data URIs (empty array if extraction fails or video exceeds maxVideoSizeMB).
   */
  async extractVideoFrames(videoBuffer, { durationSec = 0, maxFrames = null } = {}) {
    if (!videoBuffer || videoBuffer.length === 0 || !ffmpegPath) return [];
    const maxBytes = Math.max(5, Number(this.config.media?.maxVideoSizeMB) || 25) * 1024 * 1024;
    if (videoBuffer.length > maxBytes) {
      this.logger?.debug(`Video exceeds ${Math.round(maxBytes / (1024 * 1024))}MB limit; using thumbnail fallback.`);
      return [];
    }

    const targetFrames = Math.max(1, Math.min(4, Number(maxFrames ?? this.config.media?.videoMaxFrames) || 3));
    const dur = Math.max(0, Number(durationSec) || 0);

    // Pick evenly spaced timestamps (start, middle, near-end) based on known video duration
    let timestamps = [0];
    if (targetFrames === 1 || (dur > 0 && dur < 2)) {
      timestamps = [dur > 0.5 ? dur * 0.3 : 0];
    } else if (dur >= 2) {
      timestamps = [];
      for (let i = 0; i < targetFrames; i++) {
        const ratio = (i + 0.5) / targetFrames;
        timestamps.push(Math.max(0, Math.min(dur - 0.2, dur * ratio)));
      }
    } else {
      // Unknown duration: attempt 0s, 2s, 5s (keep whichever succeed)
      timestamps = [0, 2, 5].slice(0, targetFrames);
    }

    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `wa-vid-${crypto.randomBytes(4).toString('hex')}-`));
    const inputPath = path.join(workDir, 'input.mp4');
    const frames = [];

    try {
      fs.writeFileSync(inputPath, videoBuffer);
      for (let i = 0; i < timestamps.length; i++) {
        const outPath = path.join(workDir, `frame-${i}.jpg`);
        try {
          await runFfmpegExtractFrame(inputPath, outPath, timestamps[i]);
          const rawFrame = fs.readFileSync(outPath);
          if (rawFrame.length > 0) {
            const dataUrl = await this.prepareImageDataUrl(rawFrame, { maxDimOverride: 768 });
            if (dataUrl) frames.push(dataUrl);
          }
        } catch {
          // If a later timestamp is past EOF, stop seeking further
          if (i > 0) break;
        }
      }
      return frames;
    } catch (err) {
      this.logger?.warn(`Video frame extraction failed: ${err.message}`);
      return frames;
    } finally {
      try {
        fs.rmSync(workDir, { recursive: true, force: true });
      } catch {
        // Ignore temp cleanup failure
      }
    }
  }

  /**
   * Lazily load (and auto-download on first run) the local Whisper ONNX pipeline.
   */
  async _getWhisperPipeline() {
    if (!this._whisperPipelinePromise) {
      const modelId = this.config.whisper.model || 'onnx-community/whisper-small';
      this.logger?.info(`Loading local Whisper model (${modelId}). First run will download model files to data/models/...`);

      this._whisperPipelinePromise = pipeline('automatic-speech-recognition', modelId, {
        dtype: {
          encoder_model: 'fp32',
          decoder_model_merged: 'q4',
        },
        device: 'cpu',
      }).then((pipe) => {
        this.logger?.info(`Local Whisper model ready (${modelId}).`);
        return pipe;
      }).catch((err) => {
        this._whisperPipelinePromise = null;
        throw err;
      });
    }
    return this._whisperPipelinePromise;
  }

  async preloadWhisperIfEnabled() {
    if (!this.config.whisper.enabled || !this.config.whisper.preloadOnStart) return;
    try {
      await this._getWhisperPipeline();
    } catch (err) {
      this.logger?.error(`Whisper preload failed (will retry on first voice note): ${err.message}`);
    }
  }

  /**
   * Transcribe an incoming WhatsApp voice message buffer locally using Whisper.
   * Serialized in a queue so CPU stays responsive on limited PCs.
   */
  transcribeVoice(audioBuffer) {
    const task = this._whisperQueue.then(async () => {
      if (!this.config.whisper.enabled) return null;

      try {
        const pcm = await decodeAudioToFloat32Pcm(audioBuffer);
        const transcriber = await this._getWhisperPipeline();

        const options = {
          task: 'transcribe',
          chunk_length_s: 30,
          stride_length_s: 5,
          return_timestamps: false,
        };
        if (this.config.whisper.language) {
          options.language = this.config.whisper.language;
        }

        const result = await transcriber(pcm, options);
        const text = typeof result?.text === 'string' ? result.text.trim() : '';
        return text || null;
      } catch (err) {
        this.logger?.error(`Voice transcription failed: ${err.message}`);
        return null;
      }
    });

    this._whisperQueue = task.catch(() => {});
    return task;
  }
}
