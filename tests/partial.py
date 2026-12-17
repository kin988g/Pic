"""Verify a corrupt image cannot stop other products or silently enter the ZIP."""
from tempfile import TemporaryDirectory
from pathlib import Path
import os, shutil, zipfile
from PIL import Image, ImageDraw
from openpyxl import Workbook
from playwright.sync_api import sync_playwright

with TemporaryDirectory() as tmp, sync_playwright() as pw:
    root = Path(tmp)
    folder = root / "photos"
    folder.mkdir()
    book = Workbook()
    book.active.append(["SKU","分类"])
    book.active.append(["T001","轮胎"])
    book.active.append(["T002","其他"])
    book.save(root / "parts.xlsx")
    for n in [1,2]:
        image = Image.new('RGB',(4096,3072),'white')
        ImageDraw.Draw(image).ellipse((750,300,3300,2850),'black')
        image.save(folder / f'T00{n}_01.jpg')
    (folder / 'T001_02.jpg').write_bytes(b'broken-photo')
    browser=pw.chromium.launch(executable_path=shutil.which("chromium"))
    page=browser.new_page()
    page.set_default_timeout(20000)
    page.goto(os.getenv("PIC_URL","http://localhost:5181"))
    page.click('#open')
    page.set_input_files('#excel',root/'parts.xlsx')
    page.set_input_files('#folder',folder)
    page.click('#run')
    page.wait_for_selector('text=3 张已匹配')
    page.click('[data-tab=flow]')
    page.fill('#pattern','main-{SKU}')
    page.click('[data-tab=auto]')
    page.fill('[aria-label=预设名称]','轮胎主图')
    page.click('text=保存当前')
    page.click('text=追加条件')
    page.select_option('[aria-label=规则条件]','field')
    page.fill('[aria-label=商品字段]','分类')
    page.fill('[aria-label=条件值]','轮胎')
    page.click('text=添加规则')
    page.check('#edit')
    page.click('[data-tab=flow]')
    page.fill('#pattern','other-{SKU}')
    page.click('#save')
    page.wait_for_selector('text=部分图片失败')
    page.click('text=重试失败项')
    page.wait_for_selector('text=部分图片失败')
    assert '失败 1' in page.inner_text('.pic-tasks')
    with page.expect_download() as report:
        page.click('text=下载报告')
    assert 'T001_02.jpg' in report.value.path().read_text()
    with page.expect_download() as result:
        page.click('text=下载成功项')
    with zipfile.ZipFile(result.value.path()) as z:
        assert sorted(z.namelist())==['main-T001.webp','other-T002.webp'],z.namelist()
    browser.close()
    print('Compound routing, 4K sources and failure isolation passed')
