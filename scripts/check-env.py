"""Read ComfyUI search paths and check dependencies without importing the GPU runtime."""
import importlib.util
import json
import os
from pathlib import Path
import sys

root = Path(sys.argv[1])
folders = {}
warnings = []
for filename in [root / "extra_model_paths.yaml", *map(Path, sys.argv[2:])]:
    if not filename.is_file():
        continue
    try:
        import yaml
        for config in (yaml.safe_load(filename.read_text(encoding="utf-8-sig")) or {}).values():
            if not config:
                continue
            base = os.path.expandvars(os.path.expanduser(config.get("base_path", "")))
            for key, folder in config.items():
                key = {"unet": "diffusion_models", "clip": "text_encoders"}.get(key, key)
                if key not in ("diffusion_models", "text_encoders", "vae", "loras", "upscale_models"):
                    continue
                for item in folder.splitlines():
                    if item:
                        folders.setdefault(key, []).append(os.path.normpath(filename.parent / base / item))
    except Exception:
        warnings.append("无法解析 " + filename.name + "，请检查 YAML 和 PyYAML。")
missing = []
for name in ("av", "numpy", "PIL"):
    try:
        __import__(name)
    except Exception:
        missing.append("Pillow" if name == "PIL" else name)
print(json.dumps(dict(folders=folders, warnings=warnings, python=sys.version.split()[0],
                      missing=missing, upscale=all(importlib.util.find_spec(n) for n in ("torch", "spandrel")))))
