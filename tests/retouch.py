"""Check that real editor changes survive restoration and affect only the subject."""
import io, os, shutil, zipfile
from PIL import Image, ImageDraw
from playwright.sync_api import sync_playwright

with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=shutil.which("chromium"))
    page = browser.new_page()
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.goto(os.getenv("PIC_URL", "http://localhost:5181"))
    photo = Image.new("RGB", (600, 400), "white")
    ImageDraw.Draw(photo).ellipse((170, 70, 430, 330), "#405060")
    buf = io.BytesIO()
    photo.save(buf, "PNG")
    page.set_input_files("#photos", dict(name="part.png", mimeType="image/png", buffer=buf.getvalue()))
    page.wait_for_selector('#stage canvas[width="1200"]')
    page.select_option("#mode", "kit")
    page.check("#hd")
    page.check("#trim")
    page.click("#enhance summary")
    slider = page.locator("[data-tone=exposure]")
    slider.fill("1")
    page.wait_for_function("""() => {
      const c = document.querySelector('#stage canvas')
      return c && c.getContext('2d').getImageData(600,600,1,1).data[0] > 75
    }""")
    page.click("#undo")
    assert slider.input_value() == "0"
    page.click("#redo")
    assert slider.input_value() == "1"
    page.click("[data-tab=flow]")
    page.select_option("#format", "png")
    page.click(".pic-project-open")
    page.wait_for_selector(".entry")
    page.reload()
    page.click(".pic-project-open")
    page.click('.entry button:text("打开") >> nth=0')
    page.wait_for_selector("text=1 张已恢复")
    assert slider.input_value() == "1" and page.is_checked("#hd")
    page.wait_for_selector('#stage canvas[width="1200"]')
    preview = page.eval_on_selector("#stage canvas", "c=>Array.from(c.getContext('2d').getImageData(600,600,1,1).data)")
    with page.expect_download() as event:
        page.click("#save")
    with zipfile.ZipFile(event.value.path()) as archive:
        out = Image.open(io.BytesIO(archive.read("part_01.png"))).convert("RGBA")
        assert list(out.getpixel((600,600))) == preview and 75 < preview[0] < 150, preview
        assert out.getpixel((5,5)) == (255,255,255,255)
    assert not errors, errors
    browser.close()
    print("Retouch, HD, undo/redo, project and PNG parity passed")
