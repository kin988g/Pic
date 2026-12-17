"""End-to-end tests for per-step preview, subject positioning and mask repair."""
import os, shutil
from pathlib import Path
from tempfile import TemporaryDirectory
from openpyxl import Workbook
from PIL import Image, ImageDraw
from playwright.sync_api import sync_playwright

with TemporaryDirectory() as tmp, sync_playwright() as pw:
    root = Path(tmp)
    folder = root / 'images'
    folder.mkdir()
    book = Workbook()
    book.active.append(['SKU'])
    book.active.append(['T01'])
    book.save(root / 'items.xlsx')
    photo = Image.new('RGB', (600, 400), 'white')
    ImageDraw.Draw(photo).rectangle((360, 150, 460, 250), 'red')
    photo.save(folder / 'T01.png')
    browser = pw.chromium.launch(executable_path=shutil.which('chromium'))
    page = browser.new_page()
    page.set_default_timeout(20000)
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.goto(os.getenv("PIC_URL", "http://localhost:5181"))
    page.click('#open')
    page.set_input_files('#excel', root / 'items.xlsx')
    page.set_input_files('#folder', folder)
    page.click('#run')
    page.wait_for_selector('text=1 张已匹配')
    page.click('#trace')
    page.wait_for_selector('.step-preview figure:nth-child(6) img')
    page.keyboard.press('Escape')
    page.select_option('#mode','solid')
    page.check('#trim')
    pixel = """() => { const c=document.querySelector('#stage canvas');
    return c?.getContext('2d').getImageData(600,600,1,1).data[1]"""
    page.wait_for_function(pixel+' === 0}')
    page.click('#paint')
    page.click('.pic-mask [data-erase]')
    canvas = page.locator('.pic-mask canvas')
    box = canvas.bounding_box()
    canvas.click(position={'x':box['width']*410/600,'y':box['height']/2})
    page.click('.pic-mask [data-save]')
    page.click('#accept')
    page.wait_for_function(pixel+' === 255}')
    page.click('#restore')
    page.wait_for_function(pixel+' === 0}')
    assert not errors,errors
    browser.close()
    print('Workflow, centering, brush and reset passed')
