# Gera instalador-clara-pc.zip com o código atual (rodar depois de qualquer mudança)
import zipfile, os
root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
out = os.path.join(root, 'instalador-clara-pc.zip')
files = ['server.js', 'clara.js', 'db.js', 'whatsapp.js', 'whatsapp-qr.js', 'whatsapp-meta.js', 'transcribe.js', 'seed-menu.js', 'print-agent.ps1', 'atualizar.ps1', 'package.json', 'package-lock.json']
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
    for f in ['instalar.bat', 'instalar.ps1']:
        z.write(os.path.join(root, 'instalador-pc', f), 'ClaraCRM-instalador/' + f)
    for f in files:
        z.write(os.path.join(root, f), 'ClaraCRM-instalador/app/' + f)
    for d in ['public', 'status-padrao']:
        for dp, _, fs in os.walk(os.path.join(root, d)):
            for f in fs:
                full = os.path.join(dp, f)
                z.write(full, 'ClaraCRM-instalador/app/' + os.path.relpath(full, root))
