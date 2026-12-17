"""Restore an imported project without the originals, verify approval and SEO output."""
from pathlib import Path
from tempfile import TemporaryDirectory
import io, os, shutil, zipfile
from playwright.sync_api import sync_playwright
from openpyxl import Workbook
from PIL import Image, ImageDraw

with TemporaryDirectory() as tmp, sync_playwright() as pw:
    root=Path(tmp)
    images=root/'photos'
    images.mkdir()
    w=Workbook()
    w.active.append(['Test catalog'])
    w.active.append(['Seller SKU','Product Title'])
    w.active.append(['RC-001','Rubber Tire'])
    w.save(root/'Supplier.xlsx')
    for i in range(3):
        im=Image.new('RGB',(600,600),'white')
        ImageDraw.Draw(im).ellipse((140,140,460,460),'red')
        im.save(images/f'RC_001_{i}.png')
    b=pw.chromium.launch(executable_path=shutil.which('chromium'))
    p=b.new_page()
    errors=[]
    p.on('pageerror',lambda e:errors.append(str(e)))
    p.set_default_timeout(12000)
    p.goto(os.getenv('PIC_URL','http://localhost:5181'))
    p.click('#open')
    p.set_input_files('#excel',root/'Supplier.xlsx')
    p.set_input_files('#folder',images)
    p.check('#advanced')
    p.click('#run')
    p.click('text=确认导入')
    p.wait_for_selector('#strip img')
    assert p.inner_text('#status')=='3 张已匹配'
    p.select_option('#size','800')
    p.click('#undo')
    assert p.input_value('#size')=='1200'
    p.click('#redo')
    assert p.input_value('#size')=='800'
    p.click('[data-tab=flow]')
    p.fill('#pattern','{商品名称}_{序号}')
    for x in ['manifest','slug','resume']:
        p.check(f'[data-seo={x}]')
    p.fill('[data-seo=widths]','320,640')
    p.click('#gallery')
    p.check('.review-row input >> nth=0')
    p.click('[data-review=approved] >> nth=0')
    p.keyboard.press('Escape')
    p.select_option('#scope','approved')
    p.click('.pic-project-open')
    with p.expect_download() as dl:
        p.click('text=备份当前')
    backup=root/'test.picstudio'
    dl.value.save_as(backup)
    p.wait_for_selector('.entry')
    shutil.rmtree(images)
    p.reload()
    p.click('.pic-project-open')
    p.click('.entry button:text("打开") >> nth=0')
    p.wait_for_selector('text=3 张已恢复')
    assert p.input_value('#scope')=='approved'
    assert p.inner_text('#verdict')=='已通过'
    for step in range(2):
        if step:
            p.click('.pic-project-open')
            p.set_input_files('.pic-projects input[type=file]',backup)
            p.wait_for_selector('.pic-projects',state='hidden')
        with p.expect_download() as dl:
            p.click('#save')
        with zipfile.ZipFile(dl.value.path()) as z:
            print(z.namelist())
            assert len(z.namelist())==4
            assert 'Rubber Tire RC-001' in z.read('images.csv').decode()
            assert Image.open(io.BytesIO(z.read('rubber-tire-01.webp'))).width==800
    assert not errors,errors
    b.close()
    print('Backup, recovery, review and SEO passed')
