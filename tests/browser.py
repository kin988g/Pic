"""Run against a fresh production preview. Requires Playwright, Chromium and Pillow."""
import io
import os
import shutil
import zipfile
from PIL import Image
from playwright.sync_api import sync_playwright

with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=shutil.which("chromium"))
    page = browser.new_page()
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.goto(os.getenv("PIC_URL", "http://localhost:5181"))
    page.set_default_timeout(15000)
    page.click("#example")
    page.wait_for_selector("#strip img")
    assert not page.is_visible("#singleBar")
    page.click("#gallery")
    page.click(".gallery-box >> nth=0")
    page.select_option("#size", "800")
    page.click("[data-tab=content]")
    page.click("text=＋形状")
    page.fill("#title", "{Missing}")
    page.wait_for_selector("#check.warn")
    page.click("[data-tab=flow]")
    page.uncheck("[data-step=text] input")
    page.select_option("#format", "png")
    page.click("#accept")
    assert not page.is_visible("#singleBar")
    page.click("#next")
    page.click("[data-tab=basic]")
    assert page.input_value("#size") == "1200"

    # Both clicks happen before the active render finishes.
    page.click("#save")
    page.evaluate("""() => {
        const [pause, cancel] = document.querySelectorAll('.pic-tasks button')
        pause.click()
        cancel.click()
    }""")
    page.click('.pic-tasks button:text("关闭")')
    with page.expect_download(timeout=60000) as event:
        page.click("#save")
    with zipfile.ZipFile(event.value.path()) as archive:
        assert len(archive.namelist()) == 32
        assert "BL-1001_02.webp" in archive.namelist()
        img = Image.open(io.BytesIO(archive.read("BL-1001_01.png")))
        assert img.size == (800, 800)
        assert img.getpixel((400, 400))[:3] == (64, 92, 244)
    for width in [390, 1024, 1440]:
        page.set_viewport_size({"width": width, "height": 820})
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    assert not errors, errors
    browser.close()
    print("Browser regression passed")
