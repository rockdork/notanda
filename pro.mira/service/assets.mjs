// Pinned runtime and model assets. Every file is verified by size and SHA-256
// before it is installed under the app-support directory.

// Direct first, then a public GitHub release mirror. Every byte is still checked
// against the pinned size and SHA-256 below, so a mirror cannot change content.
const GH = 'https://github.com';
const GH_MIRROR = 'https://gh-proxy.com/';

export const RUNTIME = {
  id: 'sherpa-onnx',
  label: 'sherpa-onnx 运行时',
  archive: 'sherpa-onnx-v1.12.14-osx-universal2-shared-no-tts.tar.bz2',
  urls: [
    `${GH}/k2-fsa/sherpa-onnx/releases/download/v1.12.14/sherpa-onnx-v1.12.14-osx-universal2-shared-no-tts.tar.bz2`,
    `${GH_MIRROR}${GH}/k2-fsa/sherpa-onnx/releases/download/v1.12.14/sherpa-onnx-v1.12.14-osx-universal2-shared-no-tts.tar.bz2`,
  ],
  bytes: 35186892,
  sha256: '60fe212f37171107d4d8939cdfc4614e4591572d2c0b6e55e30edef5e9ed0c7f',
};

const HF = 'https://huggingface.co';
const HFM = 'https://hf-mirror.com';

export const FILES = [
  {
    id: 'sensevoice',
    label: 'SenseVoice 语音识别模型（约 228 MB）',
    dest: 'model.int8.onnx',
    bytes: 239233841,
    sha256: 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51',
    urls: [
      `${HFM}/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/model.int8.onnx`,
      `${HF}/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/model.int8.onnx`,
    ],
  },
  {
    id: 'tokens',
    label: 'SenseVoice 词表',
    dest: 'tokens.txt',
    bytes: 315894,
    sha256: 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc',
    urls: [
      `${HFM}/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/tokens.txt`,
      `${HF}/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/tokens.txt`,
    ],
  },
  {
    id: 'pyannote',
    label: '说话人分割模型（约 2 MB）',
    archive: 'sherpa-onnx-pyannote-segmentation-3-0.tar.bz2',
    dest: 'pyannote/model.int8.onnx',
    bytes: 6958444,
    sha256: '24615ee884c897d9d2ba09bb4d30da6bb1b15e685065962db5b02e76e4996488',
    extractedSha256: 'd582f4b4c6b48205de7e0643c57df0df5615a3c176189be3fc461e9d18827b5d',
    extractedBytes: 1540506,
    archiveMember: 'sherpa-onnx-pyannote-segmentation-3-0/model.int8.onnx',
    urls: [
      `${GH}/k2-fsa/sherpa-onnx/releases/download/speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2`,
      `${GH_MIRROR}${GH}/k2-fsa/sherpa-onnx/releases/download/speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2`,
    ],
  },
  {
    id: 'campplus',
    label: 'CAM++ 声纹模型（约 27 MB）',
    dest: 'campplus.onnx',
    bytes: 28281139,
    sha256: 'e6af4d4c444f3dab01d991bb9b7d5af98eb979e329f6c8880a19d5553561ed25',
    urls: [
      `${HFM}/csukuangfj/speaker-embedding-models/resolve/main/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx`,
      `${HF}/csukuangfj/speaker-embedding-models/resolve/main/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx`,
    ],
  },
];

export const TOTAL_DOWNLOAD_BYTES = RUNTIME.bytes + FILES.reduce((n, f) => n + f.bytes, 0);