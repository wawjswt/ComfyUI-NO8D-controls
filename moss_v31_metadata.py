"""Runtime-only PNG metadata for Moss Pro and Moss Edit."""
import asyncio
import hashlib
import re
from aiohttp import web
import json
import logging
import os
import tempfile
from functools import lru_cache

import numpy as np
from PIL import Image
from PIL.PngImagePlugin import PngInfo
import folder_paths
from comfy.cli_args import args
from nodes import SaveImage
from server import PromptServer

SAVE = "NO8DMoss31SavePNG"


def is_edit(graph):
    encoder = graph.get("364", {})
    return (encoder.get("class_type") == "TextEncodeMOSSImageEdit"
            and encoder["inputs"].get("prompt") == ["315", 0]
            and graph.get("315", {}).get("class_type") == "NO8DPromptView"
            and graph.get("324", {}).get("class_type") == "NO8DGenerate")


def source_node(graph):
    # The base image feeds the false input of the refinement switch.
    link = graph.get("247", {}).get("inputs", {}).get("on_false")
    if is_edit(graph):
        link = graph.get("171", {}).get("inputs", {}).get("images")
        if isinstance(link, list) and link:
            upstream = graph.get(str(link[0]), {})
            if upstream.get("class_type") == "ImageUpscaleWithModel":
                link = upstream["inputs"].get("image")
    if not isinstance(link, list) or not link:
        return None, None
    key = str(link[0])
    node = graph.get(key, {})
    if node.get("class_type") == "VAEDecode":
        samples = node.get("inputs", {}).get("samples")
        if isinstance(samples, list) and len(samples) == 2:
            return str(samples[0]), None
        return None, None
    if node.get("class_type") == "LoadImage":
        origin = node.get("_meta", {}).get("no8d_source", {})
        return str(origin.get("node")), origin.get("ref") or {}
    return key, None


def original_result(key, ref, edit=False):
    job = ref.get("no8d_job")
    if not ref.get("filename"):
        return None
    queue = PromptServer.instance.prompt_queue
    if isinstance(job, str) and job:
        record = queue.get_history(prompt_id=job).get(job)
    elif edit:
        # A reopened NO8D preview may retain only the temporary image reference.
        matches = [r for r in queue.get_history().values()
                   if any(str(ident).split(".")[0] == key and
                          any(same_image(item, ref) for item in result.get("images", []))
                          for ident, result in r.get("outputs", {}).items())]
        record = matches[0] if len(matches) == 1 else None
    else:
        return None
    if not record:
        return None
    outputs = record["outputs"]
    original = record["prompt"][2]
    if original.get(key, {}).get("class_type") != "NO8DGenerate":
        return None
    texts = outputs.get("315" if edit else "318", {}).get("NO8DPromptView_output", [])
    for ident, result in outputs.items():
        if str(ident).split(".")[0] != key:
            continue
        images = result.get("images", [])
        for index, item in enumerate(images):
            if not same_image(item, ref):
                continue
            if len(texts) == 1 or len(texts) == len(images):
                return original, texts[0 if len(texts) == 1 else index]
    return None


def same_image(item, ref):
    return all(item.get(k, "") == ref.get(k, "") for k in ("filename", "type", "subfolder"))


def scalar(graph, value):
    if not isinstance(value, list):
        return value
    node = graph.get(str(value[0]), {})
    field = {"Seed (rgthree)": "seed", "PrimitiveInt": "value", "PrimitiveFloat": "value"}.get(node.get("class_type"))
    return node["inputs"].get(field) if field else None


def attach_edit(graph):
    key, ref = source_node(graph)
    if key != "324":
        return
    source, text = graph, ["315", 0]
    if ref is not None:
        result = original_result(key, ref, edit=True)
        if not result:
            logging.warning("Moss Edit: no unique source for selected preview, keeping native metadata")
            return
        source, text = result
    main = source[key]["inputs"]
    extra = {"final_text": text}
    for name in ("seed", "steps", "cfg", "denoise"):
        value = main.get(name)
        if ref is not None:
            value = scalar(source, value)
            if not isinstance(value, (float, int)) or value < 0:
                return
        extra["actual_" + name] = value
    save = graph["171"]
    graph["171"] = {**save, "class_type": SAVE, "inputs": {**save["inputs"], **extra}}


V32_ID = "e75841fb-91f1-4a5d-8eaa-b5831992c1f0"
V41_ID = "d65e21f7-c420-47de-9c79-ba64b95680ea"
V40_ID = "77976562-eb6d-4b14-b993-e341296f0023"
V33_ID = "df7d8096-ef0a-4466-9054-22856868ac17"


def reuse_v32_link(data, source, text):
    """Keep the native CLIP cache key only for a stable single-result prompt."""
    workflow = (data.get("extra_data") or {}).get("extra_pnginfo", {}).get("workflow") or {}
    graph = data["prompt"]
    if workflow.get("id") not in (V32_ID, V33_ID, V40_ID, V41_ID) or graph.get("245", {}).get("class_type") != "NO8DGenerate":
        return False
    if not isinstance(text, str) or not text.strip():
        return False
    expected = {"315": "NO8DPromptView", "316": "NO8DKreaStyleSelector",
                "317": "NO8DPromptMerge", "318": "NO8DPromptView",
                "163": "CLIPLoader", "183": "CLIPTextEncode"}
    for key, kind in expected.items():
        current = graph.get(key, {})
        prior = source.get(key, {})
        if current.get("class_type") != kind or prior.get("class_type") != kind:
            return False
        if current.get("inputs") != prior.get("inputs"):
            return False
    if graph["183"]["inputs"].get("clip") != ["163", 0]:
        return False
    if graph["318"]["inputs"].get("text") != ["317", 0]:
        return False
    merge = graph["317"]["inputs"]
    links = [v for v in merge.values() if isinstance(v, list)]
    if sorted(links, key=str) != [["315", 0], ["316", 0]]:
        return False
    if any(isinstance(v, list) for k in ("315", "316") for v in graph[k]["inputs"].values()):
        return False
    style = graph["316"]["inputs"]
    if style.get("random_mode") or style.get("output_all"):
        return False
    try:
        selected = json.loads(style.get("selected_styles") or "[]")
    except (TypeError, ValueError):
        return False
    return isinstance(selected, list) and len(selected) <= 1


def attach_metadata(data):
    graph = data.get("prompt", {})
    if not args.disable_metadata and graph.get("171", {}).get("class_type") == "SaveImage" and is_edit(graph):
        attach_edit(graph)
        return data
    types = {"171": "SaveImage", "183": "CLIPTextEncode",
             "318": "NO8DPromptView", "238": "Power Lora Loader (rgthree)",
             "170": "UNETLoader"}
    if args.disable_metadata or any(graph.get(k, {}).get("class_type") != t for k, t in types.items()):
        return data
    inputs = graph["171"]["inputs"]
    key, ref = source_node(graph)
    sampler = graph.get(key, {}).get("class_type")
    if sampler not in ("KSampler", "NO8DGenerate") or graph.get("245", {}).get("class_type") != sampler:
        return data
    if sampler == "KSampler" and (ref is not None or
            graph.get("247", {}).get("inputs", {}).get("on_false") != ["326", 0] or
            graph.get("327", {}).get("inputs", {}).get("samples") != ["245", 0]):
        return data
    main = graph[key]["inputs"]
    text = graph["183"]["inputs"].get("text")
    if text != ["318", 0] or inputs.get("images") != ["243", 0]:
        return data
    if ref is None and any(n.get("_meta", {}).get("no8d_source") for n in graph.values()):
        # A manually selected refinement is not the current base generation.
        return data
    if ref is not None:
        # Never evaluate the random style/seed again just to annotate a PNG.
        result = original_result(key, ref)
        if not result:
            logging.warning("NO8D: source history unavailable, preserving native PNG metadata only")
            return data
        source, text = result
        main = source[key]["inputs"]
        seed = main["seed"]
        steps = main["steps"]
        if seed == ["195", 0]:
            seed = source["195"]["inputs"]["seed"]
        if steps == ["250", 1]:
            steps = max(1, min(10000, source["259"]["inputs"]["value"]))
            # The selected draft can predate a change to the V3.3 quick switch.
            calc = source["250"]["inputs"]
            if (calc.get("values.b") == ["346", 0]
                    and calc.get("expression") == "max(1,min(4 if b else 10000,a))"
                    and source.get("346", {}).get("inputs", {}).get("value") is True):
                steps = min(steps, 4)
            elif (calc.get("values.b") == ["346", 1]
                  and source.get("346", {}).get("class_type") == "CustomCombo"
                  and source["346"]["inputs"].get("choice") in ("急速预览", "快速抽卡")):
                steps = 4
        if not isinstance(seed, int) or not isinstance(steps, int) or seed < 0:
            return data
        # Only change the submitted copy, keeping shared refinement inputs
        # consistent with the selected result even after a random draw.
        refine = graph["245"]["inputs"]
        if refine.get("seed") == ["195", 0]:
            refine["seed"] = seed
        if not reuse_v32_link(data, source, text):
            graph["183"]["inputs"]["text"] = text
    else:
        seed, steps = main["seed"], main["steps"]
    extra = dict(final_text=text, actual_seed=seed, actual_steps=steps,
                 actual_cfg=main["cfg"], actual_denoise=main["denoise"])
    graph["171"] = {**graph["171"], "class_type": SAVE, "inputs": {**inputs, **extra}}
    return data


def file_stamp(stat):
    return stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns, stat.st_dev, stat.st_ino


@lru_cache(maxsize=256)
def digest(path, stamp):
    # Keep only a path fingerprint, file identity and the public resource hash.
    cache = None
    try:
        root = folder_paths.get_system_user_directory("no8d_hashes")
        key = hashlib.sha256(os.fsencode(os.path.normcase(os.path.abspath(path)))).hexdigest()
        cache = os.path.join(root, key + ".json")
        with open(cache, "r", encoding="ascii") as f:
            entry = json.load(f)
        if isinstance(entry, dict) and entry.get("stamp") == list(stamp):
            value = entry.get("hash")
            if isinstance(value, str) and len(value) == 10 and all(c in "0123456789abcdef" for c in value):
                return value
    except (AttributeError, OSError, ValueError):
        pass
    sha = hashlib.sha256()
    with open(path, "rb") as stream:
        for chunk in iter(lambda: stream.read(4 * 1024 * 1024), b""):
            sha.update(chunk)
    if file_stamp(os.stat(path)) != stamp:
        raise OSError("Resource changed while hashing")
    value = sha.hexdigest()[:10]
    if cache:
        tmp = None
        try:
            os.makedirs(root, exist_ok=True)
            with tempfile.NamedTemporaryFile(mode="w", dir=root, delete=False, encoding="ascii") as f:
                tmp = f.name
                json.dump({"stamp": stamp, "hash": value}, f)
            os.replace(tmp, cache)
        except OSError:
            if tmp:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
    return value


def resource(category, filename):
    name = os.path.splitext(os.path.basename(filename))[0]
    name = name.translate(str.maketrans({",": "_", ":": "_", '"': "_", "\n": " ", "\r": " "}))
    try:
        path = folder_paths.get_full_path(category, filename)
        if path:
            stat = os.stat(path)
            return name, digest(path, file_stamp(stat))
    except OSError:
        logging.warning("Moss V3.1: resource hash unavailable for %s", name)
    return name, None


def resources(graph):
    def inp(key):
        return graph.get(str(key), {}).get("inputs", {})

    parts = []
    model = inp(170).get("unet_name")
    if model:
        name, value = resource("diffusion_models", model)
        parts.append("Model: " + name)
        if value:
            parts.append("Model hash: " + value)
    edit = is_edit(graph)
    active = [inp(237), inp(362)] if edit else [inp(237)]
    if inp(300).get("value"):
        control = inp(236 if inp(221).get("value") else 211)
        weight = control.get("strength_model", 1)
        if weight == ["313", 0]:
            weight = inp(303).get("value", 100)
        if weight:
            active.append(control)
    files = [n["lora_name"] for n in active if n.get("lora_name")
             and (scalar(graph, n.get("strength_model", 1)) if edit else n.get("strength_model", 1))]
    files.extend(v["lora"] for v in inp(420 if edit else 238).values()
                 if isinstance(v, dict) and v.get("on") and v.get("lora") and v.get("strength", 1))
    hashes = []
    for filename in dict.fromkeys(files):
        name, value = resource("loras", filename)
        if value:
            hashes.append(f"{name}: {value}")
    if hashes:
        parts.append('Lora hashes: "' + ", ".join(hashes) + '"')
    return parts


class MossSave(SaveImage):
    CATEGORY = "NO8D-controls"
    FUNCTION = "save_moss"

    @classmethod
    def INPUT_TYPES(cls):
        spec = SaveImage.INPUT_TYPES()
        spec["required"].update({name: (kind, {"forceInput": True}) for name, kind in (
            ("final_text", "STRING"), ("actual_seed", "INT"), ("actual_steps", "INT"),
            ("actual_cfg", "FLOAT"), ("actual_denoise", "FLOAT"))})
        return spec

    def save_moss(self, images, filename_prefix, final_text, actual_seed, actual_steps,
                  actual_cfg, actual_denoise, prompt=None, extra_pnginfo=None):
        if args.disable_metadata or not prompt:
            return super().save_images(images, filename_prefix, prompt, extra_pnginfo)
        graph = dict(prompt)
        # Keep the native SaveImage declaration in the embedded API graph.
        graph["171"] = {**graph["171"], "class_type": "SaveImage",
                        "inputs": {k: graph["171"]["inputs"][k] for k in ("images", "filename_prefix")}}
        key, ref = source_node(graph)
        result = original_result(key, ref, edit=is_edit(graph)) if ref else None
        source = result[0] if result else graph
        main = source[key]["inputs"]
        sampler = main["sampler_name"]
        sampler = {"euler": "Euler", "euler_ancestral": "Euler a"}.get(sampler, sampler)
        details = [f"Steps: {actual_steps}", f"Sampler: {sampler}",
                   f"Schedule type: {main['scheduler']}", f"CFG scale: {actual_cfg}",
                   f"Seed: {actual_seed}", f"Size: {images.shape[2]}x{images.shape[1]}",
                   f"Denoising strength: {actual_denoise}"]
        try:
            details.extend(resources(source))
        except Exception:
            logging.exception("Moss V3.1: saving prompt without optional resource information")
        parameters = final_text.strip() + "\nNegative prompt: \n" + ", ".join(details)
        info = PngInfo()
        info.add_text("parameters", parameters)
        info.add_text("prompt", json.dumps(graph))
        for key, value in (extra_pnginfo or {}).items():
            if key not in ("parameters", "prompt"):
                info.add_text(key, json.dumps(value))
        folder, base, counter, subfolder, _ = folder_paths.get_save_image_path(
            filename_prefix + self.prefix_append, self.output_dir, images.shape[2], images.shape[1])
        results = []
        for index, image in enumerate(images):
            pixels = np.clip(255. * image.cpu().numpy(), 0, 255).astype(np.uint8)
            stem = base.replace("%batch_num%", str(index))
            filename = f"{stem}_{counter:05}_.png"
            Image.fromarray(pixels).save(os.path.join(folder, filename), pnginfo=info,
                                         compress_level=self.compress_level)
            results.append({"filename": filename, "subfolder": subfolder, "type": self.type})
            counter += 1
        return {"ui": {"images": results}, "result": (images,)}


def selected_record(key, filename, job):
    def match(record):
        graph = record["prompt"][2]
        if graph.get(key, {}).get("class_type") != "NO8DGenerate":
            return None
        for ident, output in record["outputs"].items():
            if str(ident).split(".")[0] != key:
                continue
            images = output.get("images", [])
            for index, item in enumerate(images):
                if same_image(item, {"filename": filename, "type": "temp"}):
                    return record, index, len(images)
        return None

    queue = PromptServer.instance.prompt_queue
    matches = [v for v in queue.get_history(prompt_id=job, map_function=match).values() if v]
    if not matches:
        raise web.HTTPNotFound(text="Preview history unavailable")
    return matches[0]


def output_location(directory, prefix):
    if not isinstance(directory, str) or not isinstance(prefix, str):
        raise web.HTTPBadRequest(text="Invalid output location")
    directory = directory.replace("\\", "/")
    parts = directory.split("/") if directory else []
    for part in [*parts, prefix]:
        if (not part or part.endswith((" ", ".")) or len(part) > 180
                or re.search(r'[<>:"/\\|?*\x00-\x1f]', part)
                or re.fullmatch(r"CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9]", part.split(".")[0].upper())):
            raise web.HTTPBadRequest(text="Invalid folder or prefix")
    root = folder_paths.get_output_directory()
    folder = os.path.join(root, *parts)
    if "%" in directory or not folder_paths.is_within_directory(root, folder):
        raise web.HTTPBadRequest(text="Invalid output directory")
    return root, folder, os.path.join(*parts, prefix)


def save_original_png(im, info, seed, directory, prefix):
    root, _, relative = output_location(directory, prefix)
    relative = relative.replace("%seed%", seed or "original")
    folder, base, counter, subfolder, _ = folder_paths.get_save_image_path(relative, root, im.width, im.height)
    while True:
        name = f"{base}_{counter:05}_.png"
        dest = os.path.join(folder, name)
        try:
            stream = open(dest, "xb")
            break
        except FileExistsError:
            counter += 1
    try:
        with stream:
            im.save(stream, format="PNG", pnginfo=info, compress_level=4)
    except Exception:
        os.unlink(dest)
        raise
    return os.path.join(subfolder, name).replace("\\", "/")


def original_action(key, filename, job, action, directory="NO8D/Originals", prefix="NO8D_%seed%"):
    record, index, count = selected_record(key, filename, job)
    graph = record["prompt"][2]
    main = graph[key]["inputs"]
    seed = scalar(graph, main.get("seed"))
    if not isinstance(seed, int) or seed < 0:
        seed = None
    result = {"seed": str(seed) if seed is not None else None}
    if action == "seed":
        return result
    path = os.path.join(folder_paths.get_temp_directory(), filename)
    if not os.path.isfile(path) or os.path.islink(path):
        raise web.HTTPNotFound(text="Preview expired")
    with Image.open(path, formats=["PNG"]) as im:
        if action == "restore":
            if args.disable_metadata or not im.info.get("workflow"):
                raise web.HTTPConflict(text="No workflow")
            result["workflow"] = json.loads(im.info["workflow"])
            return result

        info = PngInfo()
        if not args.disable_metadata:
            for name, value in im.info.items():
                if isinstance(value, str):
                    info.add_text(name, value)
            if "prompt" not in im.info:
                info.add_text("prompt", json.dumps(graph))
            # Read the resolved prompt from this job only. Never re-run a random selector.
            edit = is_edit(graph)
            view = "315" if edit else "318"
            texts = record["outputs"].get(view, {}).get("NO8DPromptView_output", [])
            text = texts[0] if len(texts) == 1 else texts[index] if len(texts) == count else None
            if not text:
                positive = main.get("positive")
                if isinstance(positive, list):
                    value = graph.get(str(positive[0]), {}).get("inputs", {}).get("text")
                    if isinstance(value, str):
                        text = value
            if isinstance(text, str) and text.strip() and "parameters" not in im.info:
                steps = scalar(graph, main.get("steps"))
                if main.get("steps") == ["250", 1]:
                    calc = graph.get("250", {}).get("inputs", {})
                    n = scalar(graph, calc.get("values.a"))
                    if isinstance(n, int) and calc.get("expression") in (
                            "max(1,min(4 if b else 10000,a))", "max(1,min(10000,a))"):
                        quick = "if b" in calc["expression"] and scalar(graph, calc.get("values.b"))
                        steps = max(1, min(4 if quick else 10000, n))
                sampler = main.get("sampler_name")
                fields = [("Steps", steps), ("Sampler", {"euler":"Euler", "euler_ancestral":"Euler a"}.get(sampler, sampler)),
                          ("Schedule type", main.get("scheduler")), ("CFG scale", scalar(graph, main.get("cfg"))),
                          ("Seed", seed), ("Size", f"{im.width}x{im.height}"),
                          ("Denoising strength", scalar(graph, main.get("denoise")))]
                details = [f"{k}: {v}" for k, v in fields if v is not None]
                if graph.get("170", {}).get("class_type") == "UNETLoader":
                    details.extend(resources(graph))
                info.add_text("parameters", text.strip() + "\nNegative prompt: \n" + ", ".join(details))
        result["file"] = save_original_png(im, info, result["seed"], directory, prefix)
        return result


async def preview_action(request):
    data = await request.json()
    if not isinstance(data, dict):
        raise web.HTTPBadRequest()
    name, key, job, action = (data.get(k) for k in ("filename", "node", "job", "action"))
    if (not isinstance(name, str) or not re.fullmatch(r"ComfyUI_temp_[A-Za-z0-9_]+[.]png", name)
            or not isinstance(key, str) or not key or (job is not None and not isinstance(job, str))
            or action not in ("save", "seed", "restore")):
        raise web.HTTPBadRequest()
    return web.json_response(await asyncio.to_thread(
        original_action, key, name, job, action, data.get("directory", "NO8D/Originals"),
        data.get("prefix", "NO8D_%seed%")))


def register(mapping):
    PromptServer.instance.routes.post("/no8d/generate/original")(preview_action)
    mapping[SAVE] = MossSave
    PromptServer.instance.add_on_prompt_handler(attach_metadata)
