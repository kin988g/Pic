"""Built editor with an optional SHA-pinned full model. PIC_FULL points to u2net.onnx."""
import os, shutil
from playwright.sync_api import sync_playwright
from photos import sample

with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=shutil.which("chromium"))
    page = browser.new_page()
    page.set_default_timeout(90000)
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.goto(os.getenv("PIC_URL", "http://localhost:5181"))
    import io
    buf = io.BytesIO()
    sample("blox.jpg").save(buf, "PNG")
    page.set_input_files("#photos", dict(name="blox.png", mimeType="image/png", buffer=buf.getvalue()))
    page.wait_for_selector('#stage canvas[width="1200"]')
    page.select_option("#mode", "ai")
    page.wait_for_selector("#busy", state="hidden")
    get = lambda: page.eval_on_selector("#stage canvas", "c=>c.toDataURL()")
    lite = get()
    page.select_option("#net", "u2net")
    page.wait_for_selector('#stage:has-text("请先")')
    page.set_input_files("#weightsFile", dict(name="bad.onnx",mimeType="application/octet-stream",buffer=b"bad"))
    page.wait_for_selector('#weightsStatus:has-text("无法识别")')
    page.set_input_files("#weightsFile", os.environ["PIC_FULL"])
    page.wait_for_selector('#weightsStatus:has-text("校验通过")')
    page.wait_for_selector('#stage canvas[width="1200"]')
    assert get() != lite
    page.select_option("#net", "lite")
    page.wait_for_selector("#busy", state="hidden")
    assert get() == lite
    assert not errors, errors
    browser.close()
    print("Missing and invalid weights blocked, full model ran, lite cache unchanged")
