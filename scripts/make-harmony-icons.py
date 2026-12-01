"""Build HarmonyOS layered-icon resources from Chrome-rendered vector masters."""
import os
import sys
from PIL import Image

repo = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else '.')
icons_dir = os.path.join(repo, 'assets', 'icons')

src = Image.open(os.path.join(icons_dir, 'icon-1024.png')).convert('RGBA')
bg = Image.open(os.path.join(icons_dir, 'harmony-bg-1024.png')).convert('RGBA')
fg = Image.open(os.path.join(icons_dir, 'harmony-fg-1024.png')).convert('RGBA')

targets = [
    os.path.join(repo, 'apps', 'harmony', 'AppScope', 'resources', 'base', 'media'),
    os.path.join(repo, 'apps', 'harmony', 'entry', 'src', 'main', 'resources', 'base', 'media'),
]

for d in targets:
    os.makedirs(d, exist_ok=True)
    bg.resize((512, 512), Image.LANCZOS).save(os.path.join(d, 'background.png'), 'PNG', optimize=True)
    fg.resize((512, 512), Image.LANCZOS).save(os.path.join(d, 'foreground.png'), 'PNG', optimize=True)
    src.resize((256, 256), Image.LANCZOS).save(os.path.join(d, 'startIcon.png'), 'PNG', optimize=True)
    src.resize((216, 216), Image.LANCZOS).save(os.path.join(d, 'app_icon.png'), 'PNG', optimize=True)

print('harmony icons written')
