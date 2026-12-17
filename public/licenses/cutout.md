# AI 抠图

使用 [U²-Net](https://github.com/xuebinqin/U-2-Net) 的轻量 U²-NetP 模型，原项目采用 Apache 2.0 协议，参见 U2NET.txt。模型来自 [rembg 发布的 ONNX 文件](https://github.com/danielgatis/rembg/releases/download/v0.0.0/u2netp.onnx)，本项目未修改该文件。该下载页未另列权重授权，商用分发前应核对权重及训练数据相关许可。

SHA-256 为 `309c8469258dda742793dce0ebea8e6dd393174f89934733ecc8b14c76f4ddd8`。已与 rembg 公布的 MD5 `8e83ca70e441ab06c318d82300c84806` 核对。

可选的 [RMBG-1.4](https://huggingface.co/briaai/RMBG-1.4) 由 BRIA AI 发布，采用 bria-rmbg-1.4 许可，仅限非商业用途，商业使用需另行取得 BRIA 授权。本项目不随附该权重，由用户在浏览器中从 HuggingFace 固定提交 da1d078 下载或自行载入，按 SHA-256 校验。运行它时另行加载约 21.9 MB 的 WebGPU 版 WASM 引擎。

[ONNX Runtime Web](https://github.com/microsoft/onnxruntime) 采用 MIT 协议，参见 onnxruntime-web.txt。首次使用时浏览器按需从本站加载模型约 4.6 MB 与 WASM 引擎约 11.2 MB（未压缩），在本地工作线程推理。每张图仅缓存 320×320 的透明度遮罩，同一素材重新排版时复用，刷新页面后清除。透明件、细小零件、多件商品和复杂场景需要人工复核。
