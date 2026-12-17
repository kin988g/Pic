"""Exercise separate OCR coordinates on two files with identical labels."""
import io, os, shutil, zipfile
from tempfile import TemporaryDirectory
from pathlib import Path
from openpyxl import Workbook
from PIL import Image, ImageDraw, ImageFont
from playwright.sync_api import sync_playwright

with TemporaryDirectory() as tmp, sync_playwright() as pw:
    root = Path(tmp)
    folder = root / "photos"
    folder.mkdir()
    book = Workbook()
    book.active.append(["SKU"])
    book.active.append(["Z001"])
    book.save(root / "items.xlsx")
    for i, y in enumerate([120,480]):
        photo = Image.new('RGB', (800,800), 'white')
        ImageDraw.Draw(photo).text((100,y),'HELLO 888',font=ImageFont.truetype('DejaVuSans.ttf',85),fill='black')
        photo.save(folder / f'Z001_{i}.png')
    browser = pw.chromium.launch(executable_path=shutil.which("chromium"))
    p = browser.new_page()
    p.set_default_timeout(45000)
    p.goto(os.getenv("PIC_URL","http://localhost:5181"))
    p.click('#open')
    p.set_input_files('#excel',root/'items.xlsx')
    p.set_input_files('#folder',folder)
    p.click('#run')
    p.wait_for_selector('text=2 张已匹配')
    p.select_option('#size','800')
    p.click('[data-tab=flow]')
    p.select_option('#format','png')
    p.click('[data-tab=content]')
    p.click('#scanAll')
    p.fill('[aria-label=文字词典]','HELLO 888=')
    p.uncheck('dialog[open] input >> nth=0')
    p.click('text=开始识别')
    p.wait_for_selector('dialog[open] div label >> nth=1')
    for i in range(2):
        p.check(f'dialog[open] div label input >> nth={i}')
    p.click('text=应用勾选项')
    p.wait_for_selector('text=单图设置',strict=False)
    with p.expect_download() as download:
        p.click('#save')
    with zipfile.ZipFile(download.value.path()) as archive:
        assert len(archive.namelist())==2
        for name in archive.namelist():
            img=Image.open(io.BytesIO(archive.read(name))).convert('L')
            assert img.getextrema()==(255,255),img.getextrema()
    print('Independent OCR regions and erase passed')
