from pathlib import Path as P
import json,zipfile,sys,hashlib
from PIL import Image
from pypdf import PdfReader

def content():
    roots='assets icons marketing graphics source preview design-tokens licenses scripts validation guidelines'.split()
    files=[f for root in roots for f in P(root).rglob('*') if f.is_file() and '__pycache__' not in f.parts and not f.name.startswith('.')]
    files += list(map(P,'.gitignore Makefile package.json package-lock.json requirements.txt README.md CHANGELOG.md BRAND.md'.split()))
    return sorted(files)
def digest(data):return hashlib.sha256(data).hexdigest()
def index():
    return {'name':'VIANES Brand Assets','version':'1.0.0','entry':'preview/index.html','master':'source/mark/vianes-c3-refined.svg','algorithm':'sha256','files':{str(p):{'bytes':p.stat().st_size,'sha256':digest(p.read_bytes())} for p in content()}}
def check():
    if json.loads(P('manifest.json').read_text())!=index():raise ValueError('File index mismatch')
    pdf=PdfReader('guidelines/Vianes-Brand-Guidelines-v1.0.pdf')
    assert len(pdf.pages)==13
    assert all(len(p.extract_text())>=60 for p in pdf.pages)
    assert len(list(P('preview/boards').glob('*.png')))==5
    for board in json.loads(P('preview/boards/index.json').read_text()).values():
        assert Image.open('preview/boards/'+board['file']).size==(2400,1700)
        assert board['title'] in pdf.pages[board['page']-1].extract_text()
    print(len(content()),'indexed files verified')
action=sys.argv[1]
if action=='index':P('manifest.json').write_text(json.dumps(index(),indent=2,ensure_ascii=False)+'\n')
elif action=='verify':check()
elif action=='zip':
    check()
    out=P('../vianes-brand-assets-v1.0.0.zip')
    files=content()+[P('manifest.json')]
    with zipfile.ZipFile(out,'w',compression=zipfile.ZIP_DEFLATED,compresslevel=9) as z:
        for p in files:z.write(p,'vianes-brand/'+str(p))
    with zipfile.ZipFile(out) as z:
        assert z.testzip() is None
        for p in files:assert z.read('vianes-brand/'+str(p))==p.read_bytes()
    out.with_suffix('.zip.sha256').write_text(digest(out.read_bytes())+'  '+out.name+'\n')
    print(out,len(files),'files')
else:raise ValueError(action)
