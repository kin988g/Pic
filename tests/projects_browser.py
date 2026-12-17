# Run with Vite listening on port 5239. This test only exercises the isolated module.
from playwright.sync_api import sync_playwright
with sync_playwright() as pw:
 b=pw.chromium.launch(executable_path='/usr/bin/chromium',args=['--no-sandbox'])
 p=b.new_page(); p.set_default_timeout(3000); p.on('pageerror',lambda e:print(e));p.goto('http://localhost:5239/projects.js')
 def start():
  p.evaluate("""async()=>{document.body.innerHTML='<div></div>';const {setupProjects}=await import('/projects.js'); window.data={products:[{data:{SKU:'abc'},files:[new File(['foo'],'test.png',{type:'image/png'})]}],state:{n:1}};window.api=setupProjects(document.querySelector('div'),()=>data,v=>window.data=v);api.changed()}""")
 start()
 p.click('.pic-project-open')
 p.wait_for_selector('text=暂无项目')
 p.click('text=关闭')
 p.evaluate('data.state.n=4; api.newProject("第一");')
 p.wait_for_selector('text=已保存')
 p.evaluate('data.state.n=6;api.changed()')
 p.wait_for_selector('text=已保存')
 p.reload();start()
 p.click('.pic-project-open')
 p.click('text=打开')
 p.wait_for_selector('.pic-projects',state='hidden')
 print(p.evaluate('data.state'))
 assert p.evaluate('data.state.n')==6
 assert p.evaluate('data.products[0].files[0].text()')=='foo'
 p.click('.pic-project-open')
 p.click('text=复制')
 p.wait_for_selector('text=副本')
 with p.expect_download() as down:p.click('text=备份当前')
 d=down.value.path()
 p.on('dialog',lambda d:d.accept())
 p.locator('text=删除').first.click()
 p.wait_for_function("document.querySelectorAll('.entry').length===1")
 p.set_input_files('input[type=file]',str(d))
 p.wait_for_selector('.pic-projects',state='hidden')
 assert p.evaluate('data.products[0].files[0].text()')=='foo'
 p.click('.pic-project-open')
 p.wait_for_function("document.querySelectorAll('.entry').length===2")
 print('IDB auto-save/edit/reload/restore/duplicate/delete/backup/import OK')
