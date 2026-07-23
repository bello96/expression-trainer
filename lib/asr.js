/**
 * 语音识别模块 - 基于 sherpa-onnx-node
 * 使用 streaming recognizer 实现实时中文语音识别
 * 录音通过 Electron 渲染进程的 Web Audio API 采集，音频数据通过 IPC 传入
 */

const path = require('path');
const fs = require('fs');

let recognizer = null;
let stream = null;
let isRunning = false;

const MODELS_DIR = path.join(__dirname, '..', 'models');
const MODEL_SUBDIR = 'sherpa-onnx-streaming-paraformer-bilingual-zh-en';

/**
 * 检查模型文件是否存在
 * @returns {Object} { valid: boolean, reason?: string, missingFiles?: string[], downloadUrl?: string, message?: string }
 */
function checkModels() {
  const modelDir = path.join(MODELS_DIR, MODEL_SUBDIR);
  const downloadUrl = 'https://hf-mirror.com/csukuangfj/sherpa-onnx-streaming-paraformer-bilingual-zh-en';

  // 检查目录是否存在
  if (!fs.existsSync(MODELS_DIR)) {
    fs.mkdirSync(MODELS_DIR, { recursive: true });
  }

  if (!fs.existsSync(modelDir)) {
    return {
      valid: false,
      reason: 'model_dir_missing',
      message: `模型目录不存在: models/${MODEL_SUBDIR}/`,
      downloadUrl,
      missingFiles: ['encoder.int8.onnx', 'decoder.int8.onnx', 'tokens.txt']
    };
  }

  const files = ['encoder.int8.onnx', 'decoder.int8.onnx', 'tokens.txt'];
  const missingFiles = [];

  for (const file of files) {
    const fullPath = path.join(modelDir, file);
    if (!fs.existsSync(fullPath)) {
      missingFiles.push(file);
    }
  }

  if (missingFiles.length > 0) {
    return {
      valid: false,
      reason: 'model_files_missing',
      missingFiles,
      message: `缺失模型文件: ${missingFiles.join(', ')}`,
      downloadUrl
    };
  }

  return { valid: true };
}

/**
 * 初始化 ASR 引擎
 */
async function initASR() {
  if (recognizer) {
    // 已初始化，重置stream即可
    stream = recognizer.createStream();
    isRunning = true;
    console.log('[ASR] 重用已有引擎，创建新stream');
    return;
  }

  // 检查模型文件
  const modelCheck = checkModels();
  if (!modelCheck.valid) {
    // 抛出结构化错误,让 IPC 包装器捕获
    const error = new Error(modelCheck.message);
    error.code = modelCheck.reason;
    error.details = modelCheck;
    throw error;
  }

  const sherpa = require('sherpa-onnx-node');
  const modelDir = path.join(MODELS_DIR, MODEL_SUBDIR);

  const config = {
    featConfig: {
      sampleRate: 16000,
      featureDim: 80
    },
    modelConfig: {
      paraformer: {
        encoder: path.join(modelDir, 'encoder.int8.onnx'),
        decoder: path.join(modelDir, 'decoder.int8.onnx'),
      },
      tokens: path.join(modelDir, 'tokens.txt'),
      numThreads: 2,
      provider: 'cpu',
      debug: false
    },
    decodingMethod: 'greedy_search',
    maxActivePaths: 4,
    enableEndpoint: true,
    rule1MinTrailingSilence: 2.4,
    rule2MinTrailingSilence: 1.2,
    rule3MinUtteranceLength: 20
  };

  recognizer = new sherpa.OnlineRecognizer(config);
  stream = recognizer.createStream();
  isRunning = true;

  console.log('[ASR] 识别引擎初始化完成');
}

/**
 * 接收渲染进程发来的音频数据进行识别
 * @param {Float32Array} samples - 16kHz 单声道音频采样
 * @returns {{ text: string, isFinal: boolean } | null}
 */
function feedAudio(samples) {
  if (!isRunning || !stream || !recognizer) return null;

  // sherpa-onnx-node API: acceptWaveform({ samples, sampleRate })
  stream.acceptWaveform({ samples, sampleRate: 16000 });

  while (recognizer.isReady(stream)) {
    recognizer.decode(stream);
  }

  const result = recognizer.getResult(stream);
  const text = (result.text || '').trim();
  const isEndpoint = recognizer.isEndpoint(stream);

  if (isEndpoint && text) {
    recognizer.reset(stream);
    return { text, isFinal: true };
  } else if (text) {
    return { text, isFinal: false };
  }

  return null;
}

/**
 * 停止识别
 * @returns {string} 最后的未确认文本
 */
function stopRecognition() {
  isRunning = false;

  let finalText = '';
  if (stream && recognizer) {
    try {
      stream.inputFinished();
      while (recognizer.isReady(stream)) {
        recognizer.decode(stream);
      }
      const result = recognizer.getResult(stream);
      finalText = (result.text || '').trim();
    } catch (error) {
      console.error('[ASR] 停止识别时出错:', error);
    } finally {
      stream = null; // 清理引用
    }
  }

  console.log('[ASR] 停止录制');
  return finalText;
}

/**
 * 销毁 ASR 引擎,释放资源
 * 用于应用退出或需要重置引擎时
 */
function destroyASR() {
  if (stream) {
    stream = null;
  }
  if (recognizer) {
    recognizer = null;
  }
  isRunning = false;
  console.log('[ASR] 引擎已销毁,资源已释放');
}

module.exports = { initASR, feedAudio, stopRecognition, destroyASR };
