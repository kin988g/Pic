export const demo = [
  "珊瑚红",
  "海洋蓝",
  "向日葵黄",
  "薄荷绿",
  "香芋紫",
  "蜜桃粉",
  "天空蓝",
  "橘子橙",
].map((name, i) => {
  const color = [
    "#fa473c",
    "#256ae5",
    "#ffbb12",
    "#19bb96",
    "#986ae7",
    "#f685ad",
    "#38b6fb",
    "#ff7326",
  ][i];
  const sku = "BL-" + (1001 + i);
  return {
    data: { SKU: sku, 商品名称: name + "积木块", 货号: "T0" + i },
    files: [0, 1, 2, 3].map((n) => {
      const w = 4 - ((i + n) % 3);
      let studs = "";
      for (let j = 0; j < w; j++)
        for (let k = 0; k < 2; k++)
          studs +=
            '<g transform="translate(' +
            (j - k) * 90 +
            " " +
            (j + k) * 45 +
            ')"><path d="M-34 0v32a34 17 0 0 0 68 0V0" fill="url(#g)"/><ellipse rx="34" ry="17" fill="' +
            color +
            '"/><ellipse rx="34" ry="17" fill="white" opacity=".25" stroke="white" stroke-width="3"/></g>';
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="800">
<defs><linearGradient id="g"><stop stop-color="#000" stop-opacity=".27"/><stop offset=".45" stop-color="white" stop-opacity=".21"/><stop offset="1" stop-opacity=".24"/></linearGradient><filter id="s" x="-50%" y="-100%" width="200%" height="300%"><feGaussianBlur stdDeviation="23"/></filter></defs>
<ellipse cx="400" cy="565" rx="230" ry="52" fill="#1b2034" opacity=".23" filter="url(#s)"/>
<g fill="${color}" transform="translate(${400 - (w - 2) * 45},${335 - w * 18})">
<path d="M0 0l${90 * w} ${45 * w}v150l-180 90 -${90 * w} -${45 * w}v-150Z"/>
<path d="M-180 90l180 -90 ${90 * w} ${45 * w} -180 90Z" fill="white" opacity=".22"/>
<path d="M${90 * w} ${45 * w}v150l-180 90v-150Z" fill="black" opacity=".23"/>
<g transform="translate(0 13)">${studs}</g></g></svg>`;
      return new File([svg], sku + "_" + (n + 1) + ".svg", {
        type: "image/svg+xml",
      });
    }),
  };
});
