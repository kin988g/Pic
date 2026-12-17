"""Phone JPEG with EXIF orientation 6 and repeated camera filenames."""
import io, os, shutil, zipfile
from PIL import Image
from playwright.sync_api import sync_playwright

photo = Image.new("RGB", (640, 320), "blue")
photo.paste("red", (0, 0, 320, 320))
exif = Image.Exif()
exif[274] = 6
buf = io.BytesIO()
photo.save(buf, "JPEG", exif=exif)
file = dict(name="IMG_001.jpg", mimeType="image/jpeg", buffer=buf.getvalue())
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=shutil.which("chromium"))
    p = browser.new_page()
    p.set_default_timeout(12000)
    p.goto(os.getenv("PIC_URL", "http://localhost:5181"))
    assert p.is_visible("#welcome") and not p.is_visible("main")
    with p.expect_file_chooser() as chooser:
        p.click("#pick")
    chooser.value.set_files([file, file])
    p.wait_for_selector("#stage canvas")
    assert p.inner_text("#status") == "2 张已导入"
    assert p.eval_on_selector("#stage canvas", """c => {
      const pixel = y => c.getContext('2d').getImageData(c.width/2,c.height*y,1,1).data;
      return pixel(.35)[0]>220 && pixel(.65)[2]>220
    }""")
    with p.expect_download() as download:
        p.click("#save")
    with zipfile.ZipFile(download.value.path()) as archive:
        assert len(set(archive.namelist())) == 2, archive.namelist()
        for path in archive.namelist():
            img = Image.open(io.BytesIO(archive.read(path)))
            assert img.getpixel((600,420))[0] > 220
            assert img.getpixel((600,780))[2] > 220
    browser.close()
    print("Camera import and orientation passed")
