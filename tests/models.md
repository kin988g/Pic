# U²-Net 同图验证

对照使用 [rembg 的 U²-Net 完整模型](https://github.com/danielgatis/rembg/releases/download/v0.0.0/u2net.onnx)，共 175,997,641 字节。已核对 [rembg 指定的 MD5](https://github.com/danielgatis/rembg/blob/b189c4195590cc75fe516c9acf91da0908158c94/rembg/sessions/u2net.py) `60024c5c889badc19c04ad937298a77b`。本次下载的 SHA-256 为 `8d10d2f3bb75ae3b6d527c77944fc5e7dcd94b29809d47a739a7a728a912b491`。

[原项目](https://github.com/xuebinqin/U-2-Net) 代码采用 Apache 2.0。未在上述发布页核实权重和训练数据的独立商用授权。仓库不随附完整权重，商用及再分发前应自行核对授权。

## 复现

准备好本地权重文件和 [实拍测试环境](photos.md)，启动 Vite 开发服务器，测试期间避免修改项目文件。运行以下命令，替换权重路径和 Vite 端口。

```sh
PIC_URL=http://127.0.0.1:5173 python tests/models.py /path/to/u2net.onnx
```

脚本验证两份权重的 SHA-256，通过本地文件输入加载完整版权重，沿用相同 Worker、320 × 320 输入及预处理。脚本检查完整版套装模式在此样本的交并比至少为 0.86，召回率至少为 0.89。样本来自 OpenCV 4.12.0，取 [blox.jpg 的六个手工参考多边形](photos.py)，透明度 ≥ 128 算作前景，关闭原图边缘精修。

## 测量结果

Chromium 156.0.8078.79，Linux，单线程 WASM。

| 权重 | 模式 | 交并比 | 前景召回率 |
|---|---|---:|---:|
| U²-NetP | 单主体 | 0.7478 | 0.7587 |
| U²-NetP | 套装 | 0.8523 | 0.8825 |
| U²-Net | 单主体 | 0.8401 | 0.8611 |
| U²-Net | 套装 | 0.8767 | 0.9047 |

该图中完整模型的单主体模式提升了交并比和前景召回率。单张低分辨率实拍及近似标注不足以判断新商品的表现。应另行检查反光件、浅色件、透明件和极小配件。

## RMBG-1.4

Cursor 内置 Chromium，Windows，Intel Core Ultra 9 275HX。使用 [RMBG-1.4](https://huggingface.co/briaai/RMBG-1.4) 提交 da1d078 的 ONNX 文件，1024 × 1024 输入，同一 blox.jpg 参考多边形和阈值。

| 权重 | 模式 | 交并比 | 前景召回率 | 前景占比 |
|---|---|---:|---:|---:|
| U²-NetP | 单主体 | 0.7563 | 0.7678 | 0.331 |
| U²-NetP | 套装 | 0.8572 | 0.8923 | 0.394 |
| RMBG-1.4 fp16 | 单主体 | 0.6476 | 1.0000 | 0.652 |
| RMBG-1.4 fp16 | 套装 | 0.6476 | 1.0000 | 0.652 |

RMBG-1.4 保留了全部积木，也保留了积木下方的桌面。原始输出中积木约 0.999，上方深色背景为 0，桌面为 0.89–0.98，与归一化无关。参考多边形不含桌面，因此交并比低于 U²-NetP。在 OpenCV 的 apple.jpg、orange.jpg、box.png 上人工对照，RMBG-1.4 的边缘与果柄明显更完整，杂乱的 rubberwhale1.png 中则保留了更多周围物品。该样本不代表纯色布景商品图。

单张 1024 × 1024 推理耗时，稳定后的中位数：

| 权重 | WebGPU | WASM 单线程 |
|---|---:|---:|
| fp16（84 MiB） | 约 0.13 秒 | 约 14 秒 |
| fp32（168 MiB） | 约 0.14 秒 | 约 14 秒 |
| int8（42 MiB） | 约 10 秒（整数卷积退回 CPU） | 约 9 秒 |

同一浏览器中 U²-NetP 在 WASM 上每张约 4 秒，含解码与合成。

生产构建的模型选择、无效文件拒绝和轻量版缓存隔离可用 `PIC_FULL=/path/to/u2net.onnx python tests/full_model.py` 验证。默认预览端口为 5181，测试需联网获取校验过的样图。
