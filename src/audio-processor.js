/**
 * AudioWorklet 处理器 - 用于实时音频采集
 * 替代已废弃的 ScriptProcessorNode
 *
 * 优势:
 * - 在独立线程运行,不阻塞主线程 UI
 * - 性能更好,延迟更低
 * - 符合现代 Web Audio API 标准
 */

class ASRProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.sampleRate = 16000;
  }

  /**
   * 音频处理循环 - 由浏览器音频线程调用
   * @param {Float32Array[][]} inputs - 输入音频数据
   * @param {Float32Array[][]} outputs - 输出音频数据(未使用)
   * @param {Object} parameters - 参数(未使用)
   * @returns {boolean} - true 保持处理器活跃,false 停止
   */
  process(inputs, outputs, parameters) {
    const input = inputs[0];

    // 检查是否有输入数据
    if (input && input.length > 0) {
      const channelData = input[0]; // 获取第一个声道(单声道)

      // 将音频数据发送到主线程
      // 注意: postMessage 会自动克隆 Float32Array
      this.port.postMessage({
        type: 'audio-data',
        samples: channelData,
        sampleRate: this.sampleRate
      });
    }

    // 返回 true 保持处理器运行
    return true;
  }
}

// 注册处理器,名称必须与 AudioWorkletNode 构造时的名称匹配
registerProcessor('asr-processor', ASRProcessor);
