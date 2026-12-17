# 公开实拍样图检查

在 Chromium 156.0.8078.79（Linux）实测。使用 OpenCV 4.12.0 的公开测试素材，链接见下。脚本从官方 GitHub 仓库下载并核对 SHA-256，仅在内存中使用图片。仓库不包含照片，样本用于诊断，不能据此推定有权将图像用于商品展示。

## 复现

准备好 Python 3、Pillow、playwright 和系统 Chromium。项目根目录运行 `npm ci`、`npm run dev`，另开终端运行 `PIC_URL=http://localhost:5173 python tests/photos.py`。按开发服务器实际地址调整 PIC_URL。脚本动态导入开发服务器上的抠图模块与 OCR 面板，不适用于构建后预览地址。脚本验证资源和引擎能正常执行，并打印测量结果。退出成功不代表精度达标。

## 样本与结果

- [积木组合 blox.jpg](https://github.com/opencv/opencv/blob/4.12.0/samples/data/blox.jpg)。以积木、底座和散件的整体轮廓为目标，手工绘制 6 个近似多边形，不含投影。将 U²-NetP 输出的透明度 ≥ 128 视为前景。预测前景和手工参考的交并比为 0.748，参考前景召回率为 0.759。开启浅色背景套装模式后，同一张图上交并比为 0.852，召回率为 0.883。仍有约 12% 的参考前景未保留。边缘与遮挡的标注仅为近似值。
- [玩具混合场景 rubberwhale1.png](https://github.com/opencv/opencv/blob/4.12.0/samples/data/rubberwhale1.png)。同一阈值下，全图 12.3% 的像素被保留。鲸鱼头部取样框保留率为 100%，周围格栅、橙色织物、黄色积木三个取样框均为 0%。这些取样只代表几个小区域，无法衡量整张图的边缘精度。销售套装时应核对配件是否齐全。
- [商品包装 box.png](https://github.com/opencv/opencv/blob/4.12.0/samples/data/box.png)。Tesseract 英文和简体中文联合识别，白色 1200 × 1200 画布，长边缩放至 1080。手工选取 14 个英文、意大利文及数字样本词，按不区分大小写的完整字母数字串计数，不计位置。原始横置图命中 0/14，手工顺时针旋转 90° 后命中 5/14（Product、Crisp、Pan、Ducale、Atri）。例如 Almond 被拆为两个词。该计数不惩罚误报，不能视为整体准确率。打开应用内的四方向识别后，原始横置图命中 4/14（Product、Crisp、Pan、Ducale）。

以上三张样图不足以推算用户商品库上的平均表现，也没有检验中文包装。建议在真实商品图上单独检查小配件、套装和弧形包装字，确认后再批量应用。
