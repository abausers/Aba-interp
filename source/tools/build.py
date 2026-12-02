"""src/ 의 모듈 파일들을 한 파일(dist/index.html)로 합칩니다. 사용: python tools/build.py"""
import re, os
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
S, D = os.path.join(ROOT, 'src'), os.path.join(ROOT, 'dist')
order = ['db.js', 'recorder.js', 'speech.js', 'llm.js', 'translate.js', 'minutes.js', 'app.js']
code = []
for f in order:
    s = open(os.path.join(S, 'js', f), encoding='utf-8').read()
    s = re.sub(r"^import .*?;\s*$", "", s, flags=re.M)
    s = re.sub(r"^export (async function|function|const|class|let)", r"\1", s, flags=re.M)
    code.append(f"// ===== {f} =====\n{s}")
html = open(os.path.join(S, 'index.html'), encoding='utf-8').read()
html = html.replace('href="icons/', 'href="')
html = html.replace('<script type="module" src="js/app.js"></script>',
                    '<script type="module">\n' + "\n".join(code).replace('</script', '<\\/script') + '\n</script>')
open(os.path.join(D, 'index.html'), 'w', encoding='utf-8').write(html)
print('dist/index.html', len(html), 'bytes')
