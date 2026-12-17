"""Verify cross-SKU color matching and contact shadow after project restore."""
import io, os, shutil, zipfile
from PIL import Image, ImageDraw
from playwright.sync_api import sync_playwright


def sample(name, gray, shade):
    photo = Image.new("RGB", (400, 400), (gray,)*3)
    ImageDraw.Draw(photo).rectangle((100, 100, 299, 299), (shade,)*3)
    buf = io.BytesIO()
    photo.save(buf, "PNG")
    return dict(name=name+".png", mimeType="image/png", buffer=buf.getvalue())


with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=shutil.which("chromium"))
    page = browser.new_page()
    page.goto(os.getenv("PIC_URL", "http://localhost:5181"))
    page.set_input_files("#photos", [sample("A", 215, 100), sample("B", 190, 88)])
    page.wait_for_selector('#stage canvas[width="1200"]')
    page.select_option("#mode", "solid")
    page.click("#enhance summary")
    page.click("[data-sample]")
    page.wait_for_selector("[data-reference] [role=status]:has-text('215')")
    page.check("#shadow input[type=checkbox]")
    page.click("[data-tab=flow]")
    page.select_option("#format", "png")
    page.click(".pic-project-open")
    page.wait_for_selector(".entry")
    page.reload()
    page.click(".pic-project-open")
    page.click('.entry button:text("打开") >> nth=0')
    page.wait_for_selector("text=2 张已恢复")
    assert page.is_checked("#shadow input[type=checkbox]")
    with page.expect_download() as download:
        page.click("#save")
    with zipfile.ZipFile(download.value.path()) as z:
        for filename in ("A_01.png", "B_01.png"):
            out = Image.open(io.BytesIO(z.read(filename))).convert("RGB")
            center = out.getpixel((600,600))[0]
            assert abs(center - 100) <= 3, (filename, center)
            assert out.getpixel((600,878))[0] < 250
            assert out.getpixel((10,10)) == (255,255,255)
    browser.close()
    print("Reference matching and contact shadows passed")
