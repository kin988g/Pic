"""Exercise the production import, quality checks, pause/resume and ZIP for 404 images."""
import io
import os
import shutil
import zipfile
from pathlib import Path
from tempfile import TemporaryDirectory

from openpyxl import Workbook
from PIL import Image, ImageDraw
from playwright.sync_api import sync_playwright

with TemporaryDirectory() as tmp, sync_playwright() as pw:
    root = Path(tmp)
    book = Workbook()
    sheet = book.active
    sheet.append(["SKU", "商品名称"])
    photo = Image.new("RGB", (300, 300), "white")
    ImageDraw.Draw(photo).rectangle((90, 90, 210, 210), "red")
    for i in range(101):
        sku = f"A{i:03}"
        sheet.append([sku, "积木"])
        folder = root / "parts" / sku
        folder.mkdir(parents=True)
        for j in range(4):
            photo.save(folder / f"{j}.png")
    book.save(root / "products.xlsx")
    Image.new("RGB", (100, 100), "blue").save(root / "logo.png")

    browser = pw.chromium.launch(executable_path=shutil.which("chromium"))
    page = browser.new_page()
    page.goto(os.getenv("PIC_URL", "http://localhost:5181"))
    page.click("#open")
    page.set_input_files("#excel", root / "products.xlsx")
    page.set_input_files("#folder", root / "parts")
    page.click("#run")
    page.wait_for_selector("dialog", state="hidden")
    assert page.inner_text("#status") == "404 张已匹配"
    page.select_option("#mode", "solid")
    page.click("#colors button:nth-child(3)")
    page.click("[data-tab=content]")
    page.fill("#title", "{SKU}")
    page.set_input_files("#logo", root / "logo.png")
    page.wait_for_selector("#clearLogo")
    page.click("[data-tab=flow]")
    page.select_option("#format", "png")
    page.click("#gallery")
    page.click(".pic-gallery .blue")
    page.wait_for_function(
        "document.querySelector('.pic-gallery output').textContent.includes('404 / 404')",
        timeout=240000,
    )
    assert "异常 0 张" in page.inner_text(".pic-gallery output")
    page.keyboard.press("Escape")
    with page.expect_download(timeout=240000) as event:
        page.click("#save")
        page.click('.pic-tasks button:text("暂停")')
        page.click('.pic-tasks button:text("继续")')
    with zipfile.ZipFile(event.value.path()) as archive:
        assert len(archive.namelist()) == 404
        assert archive.testzip() is None
        img = Image.open(io.BytesIO(archive.read("A100_04.png"))).convert("RGB")
        assert img.size == (1200, 1200)
        assert img.getpixel((200, 300)) == (255, 238, 217)
        assert img.getpixel((600, 600)) == (255, 0, 0)
        assert img.getpixel((90, 90)) == (0, 0, 255)
    browser.close()
    print("404-image batch passed")
