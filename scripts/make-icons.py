"""Generate every desktop, web, and generic icon asset from assets/icons/icon-1024.png."""
import os
import shutil
import sys
from PIL import Image

repo = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else '.')
src = Image.open(os.path.join(repo, 'assets', 'icons', 'icon-1024.png')).convert('RGBA')


def save(img, path):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    img.save(path, 'PNG', optimize=True)


# --- generic size set ---
for size in (16, 24, 32, 48, 64, 128, 180, 192, 256, 512):
    save(src.resize((size, size), Image.LANCZOS), os.path.join(repo, 'assets', 'icons', f'icon-{size}.png'))

# --- Windows .ico (multi resolution) -> assets/icons & apps/desktop/assets ---
ico_sizes = [(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]
for ico_path in (
    os.path.join(repo, 'assets', 'icons', 'remotedeck.ico'),
    os.path.join(repo, 'apps', 'desktop', 'assets', 'remotedeck.ico'),
):
    os.makedirs(os.path.dirname(ico_path), exist_ok=True)
    src.save(ico_path, format='ICO', sizes=ico_sizes)
    print('ico', ico_path)

# --- web assets ---
web_public = os.path.join(repo, 'apps', 'web', 'public')
save(src.resize((512, 512), Image.LANCZOS), os.path.join(web_public, 'icon-512.png'))
save(src.resize((192, 192), Image.LANCZOS), os.path.join(web_public, 'icon-192.png'))
save(src.resize((180, 180), Image.LANCZOS), os.path.join(web_public, 'apple-touch-icon.png'))
save(src.resize((32, 32), Image.LANCZOS), os.path.join(web_public, 'favicon-32.png'))
shutil.copyfile(os.path.join(repo, 'assets', 'icon.svg'), os.path.join(web_public, 'icon.svg'))

# --- desktop tray / window icon ---
desktop_assets = os.path.join(repo, 'apps', 'desktop', 'assets')
save(src.resize((256, 256), Image.LANCZOS), os.path.join(desktop_assets, 'icon-256.png'))
save(src.resize((64, 64), Image.LANCZOS), os.path.join(desktop_assets, 'tray-64.png'))
print('done')
