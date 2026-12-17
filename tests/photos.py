"""Run with Vite dev server active. Download pinned samples into memory only."""
import base64
import hashlib
import io
import os
import re
import shutil
from urllib.request import urlopen

from PIL import Image, ImageDraw, ImageChops
from playwright.sync_api import sync_playwright

SOURCE = "https://raw.githubusercontent.com/opencv/opencv/4.12.0/samples/data/"
HASHES = {
    "blox.jpg": "11115aa2cac174b7b01f907196e077ce19dd164145b82dd68129f92bdcae6884",
    "rubberwhale1.png": "eb312435369dac9efcc92f7e098edbd9ed8d7e6dfede8b3b4d8e3702cd80b796",
    "box.png": "1094629c1e2ebbc8a9ae2c9c63e18c1dff0f5f1481146e02f3b11a3d30feb20a",
}


def sample(name):
    with urlopen(SOURCE + name, timeout=30) as response:
        data = response.read()
    if hashlib.sha256(data).hexdigest() != HASHES[name]:
        raise ValueError("Unexpected photo contents: " + name)
    return Image.open(io.BytesIO(data))


def encode(photo):
    buf = io.BytesIO()
    photo.save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()


def mask(page, photo, multi=False, hd=False, model="lite"):
    png = page.evaluate("""async ([data,multi,hd,model]) => {
        const {cutout} = await import('/cutout.js')
        const file = new File([await (await fetch(data)).blob()], 'test.png', {type:'image/png'})
        return (await cutout(file,multi,hd,undefined,model)).toDataURL()
    }""", [encode(photo),multi,hd,model])
    alpha = Image.open(io.BytesIO(base64.b64decode(png.split(",")[1]))).getchannel("A")
    assert alpha.size == photo.size
    return alpha.point(lambda i: 255 if i >= 128 else 0, mode="1")


def ocr(page, photo, oriented=False):
    return page.evaluate("""async ([data,oriented]) => {
        const {setupOCR} = await import('/ocr.js')
        const img = new Image()
        img.src=data
        await img.decode()
        const canvas=document.createElement('canvas')
        canvas.width=canvas.height=1200
        const ctx=canvas.getContext('2d')
        ctx.fillStyle='white'
        ctx.fillRect(0,0,1200,1200)
        const scale=1080/Math.max(img.width,img.height)
        const w=Math.round(scale*img.width),h=Math.round(scale*img.height)
        ctx.drawImage(img,(1200-w)/2,(1200-h)/2,w,h)
        const panel=document.createElement('article')
        const tool=setupOCR(panel,()=>canvas,()=>{})
        if(oriented)panel.querySelector('input[data-key=orientation]').checked=true
        await panel.querySelector('button').onclick()
        if(panel.textContent.includes('识别失败'))throw new Error('OCR failed')
        return tool.get().map(x=>x.label)
    }""", [encode(photo), oriented])


# Approximate polygons marked by hand on the original 256x256 source.
BLOCKS = [
    [(25,104),(71,63),(166,61),(231,98),(229,136),(197,179),(85,185),(25,139)],
    [(137,161),(149,151),(170,160),(168,199),(156,212),(136,205)],
    [(9,153),(32,149),(50,164),(49,188),(27,192),(11,175)],
    [(10,186),(62,181),(63,230),(11,230)],
    [(75,230),(100,191),(117,200),(115,225),(91,240)],
    [(187,214),(220,194),(240,202),(237,222),(205,241),(186,231)],
]
WORDS = ["Product", "Italy", "Crisp", "Almond", "Cookies", "Bastoncini",
         "Pan", "Ducale", "Atri", "Peso", "Netto", "250", "Net", "WT"]


def count(binary):
    return binary.histogram()[255]


def run(page):
    photo = sample("blox.jpg")
    predicted = mask(page, photo)
    reference = Image.new("1", photo.size, 0)
    draw = ImageDraw.Draw(reference)
    for polygon in BLOCKS:
        draw.polygon(polygon, fill=255)
    intersection = count(ImageChops.logical_and(predicted, reference))
    union = count(ImageChops.logical_or(predicted, reference))
    assert 0 < count(predicted) < photo.width * photo.height
    print(f"Block foreground IoU {intersection/union:.3f}, recall {intersection/count(reference):.3f}")

    kit=mask(page,photo,True)
    shared=count(ImageChops.logical_and(kit,reference))
    print(f"Kit IoU {shared/count(ImageChops.logical_or(kit,reference)):.3f}, recall {shared/count(reference):.3f}")
    refined=mask(page,photo,True,True)
    retained=count(ImageChops.logical_and(refined,reference))
    iou=retained/count(ImageChops.logical_or(refined,reference))
    print(f"Refined kit IoU {iou:.3f}, recall {retained/count(reference):.3f}")
    assert iou >= 0.83 and retained >= shared*0.98
    whale = mask(page, sample("rubberwhale1.png"))
    print(f"Rubber whale scene foreground fraction {count(whale)/(whale.width*whale.height):.3f}")
    for name, box in [("whale head", (245,115,285,156)), ("lattice", (25,12,65,52)),
                      ("orange knit", (453,36,493,76)), ("yellow block", (455,315,495,355))]:
        crop=whale.crop(box)
        print(f"Retained in {name} probe: {count(crop)/(crop.width*crop.height):.3f}")

    package = sample("box.png")
    for angle, img in [
        ("original", package),
        ("upright", package.transpose(Image.Transpose.ROTATE_270)),
        ("oriented", package),
    ]:
        lines = ocr(page, img, oriented=angle == "oriented")
        tokens = set(re.findall(r"[a-z0-9]+", " ".join(lines).lower()))
        found = [word for word in WORDS if word.lower() in tokens]
        print(angle, f"{len(found)}/{len(WORDS)} exact tokens:",found)
        print("Raw OCR:",lines)


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=shutil.which("chromium"))
        page = browser.new_page()
        page.goto(os.getenv("PIC_URL", "http://localhost:5173"))
        page.click("#example")
        page.wait_for_selector("#strip img")
        run(page)
        browser.close()
