"""Makes the optional rerankers for a Windows graphics card.

usage: python scripts/export-gpu-rerankers.py MODEL_ROOT
needs: pip install torch transformers onnx

MODEL_ROOT is the folder that `prepare-meta.mjs --model-root` uses. The script converts two
published models (both Apache-2.0) to half-precision ONNX files. It changes two things:

- Rows. DirectML plans its work again for each new input shape, and that costs more than the work.
  So a row always has 512 tokens, with up to 8 query-passage pairs. A pair sees only itself.
- Masks. The published models hide a token with the lowest half-precision number. Where a token has
  only hidden neighbors, the sum overflows on DirectML and spoils the score. -10000 is enough.

Neither changes a score. The script compares both models with the originals before it writes a file.
"""

import hashlib
import importlib.util
import sys
from pathlib import Path

import torch
from huggingface_hub import hf_hub_download
from safetensors.torch import load_file
from transformers import AutoModel, AutoTokenizer

MODELS = {
    "cross-encoder/ettin-reranker-17m-v1": "9e4aa35321a6dd1a43ca313f500c4b4f7cfb5cc6",
    "cross-encoder/ettin-reranker-150m-v1": "025501c4e0f9bbeb4c5b198318e0089ff061cc14",
}
FILE = "onnx/packed_fp16.onnx"
ROW_TOKENS = 512
ROW_PAIRS = 8
HIDDEN = -10000.0


class Packed(torch.nn.Module):
    """Scores each pair of each row. `segment` numbers the pair of a token. Padding has 0."""

    def __init__(self, body, head):
        super().__init__()
        self.body = body
        self.head = head
        at = torch.arange(ROW_TOKENS)
        near = (at[:, None] - at[None, :]).abs() <= body.config.local_attention // 2
        self.register_buffer("near", near[None], persistent=False)
        numbers = torch.arange(1, ROW_PAIRS + 1)[None, :, None]
        self.register_buffer("numbers", numbers, persistent=False)

    def forward(self, input_ids, segment):
        def mask(visible):
            return (~visible[:, None]).to(self.body.dtype) * HIDDEN

        own = (segment[:, :, None] == segment[:, None, :]) & (segment[:, None, :] > 0)
        masks = {"full_attention": mask(own), "sliding_attention": mask(own & self.near)}
        tokens = self.body(input_ids=input_ids, attention_mask=masks)[0].float()
        pair = (segment[:, None, :] == self.numbers).float()
        # The head reads the first token of each pair.
        before = torch.cat([torch.zeros_like(pair[..., :1]), pair[..., :-1]], -1)
        return self.head((pair * (1 - before)) @ tokens)[..., 0].float()


class Head(torch.nn.Module):
    """Dense with GELU, layer norm, dense to one number. It stays at full precision."""

    def __init__(self, name):
        super().__init__()
        first, norm, last = (
            load_file(hf_hub_download(name, f"{part}/model.safetensors", revision=MODELS[name]))
            for part in ("2_Dense", "3_LayerNorm", "4_Dense")
        )
        size = len(first["linear.weight"])
        self.first = torch.nn.Linear(size, size, bias="linear.bias" in first)
        self.norm = torch.nn.LayerNorm(size)
        self.last = torch.nn.Linear(size, 1)
        for layer, weights in ((self.first, first), (self.last, last), (self.norm, norm)):
            state = {key.split(".")[-1]: value.float() for key, value in weights.items()}
            layer.load_state_dict(state)

    def forward(self, pooled):
        return self.last(self.norm(torch.nn.functional.gelu(self.first(pooled))))


def load(name, kind):
    options = {"revision": MODELS[name], "attn_implementation": "eager", "dtype": kind}
    return Packed(AutoModel.from_pretrained(name, **options).eval(), Head(name))


def export(name, root):
    tokenizer = AutoTokenizer.from_pretrained(name, revision=MODELS[name])
    text = "The recall reads the best passages of each record with the query. "
    pairs = [("what does recall read", text * n) for n in (1, 3, 12, 2)]
    pairs += [("which record is current", text * n) for n in (30, 5, 40)]
    rows = [[0, 1, 2, 3], [4, 5], [6]]
    ids = torch.full((len(rows), ROW_TOKENS), tokenizer.pad_token_id)
    segment = torch.zeros_like(ids)
    for r, row in enumerate(rows):
        at = 0
        for number, n in enumerate(row, 1):
            tokens = tokenizer(*pairs[n], truncation=True, max_length=ROW_TOKENS)["input_ids"]
            ids[r, at : at + len(tokens)] = torch.tensor(tokens)
            segment[r, at : at + len(tokens)] = number
            at += len(tokens)
        assert at <= ROW_TOKENS

    packed = load(name, torch.float32)
    with torch.no_grad():
        scores = packed(ids, segment)
        for r, row in enumerate(rows):
            for slot, n in enumerate(row):
                batch = tokenizer(
                    *pairs[n], truncation=True, max_length=ROW_TOKENS, return_tensors="pt"
                )
                published = packed.head(packed.body(**batch)[0][:, 0])
                change = abs(float(scores[r, slot]) - float(published))
                if not change < 1e-3:
                    raise SystemExit(f"{name}: a score changed by {change}. Nothing was written.")

    path = root / name / FILE
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(".tmp")
    names = ["input_ids", "segment"]
    torch.onnx.export(
        load(name, torch.float16),
        (ids, segment),
        str(temporary),
        input_names=names,
        output_names=["score"],
        dynamic_axes={key: {0: "rows"} for key in (*names, "score")},
        opset_version=17,
        dynamo=False,
    )
    temporary.replace(path)
    print(f"{path} {path.stat().st_size} {hashlib.sha256(path.read_bytes()).hexdigest()}")


def main(root):
    if importlib.util.find_spec("onnx") is None:
        # The exporter opens the file again only to add custom functions. These models have none.
        from torch.onnx._internal.torchscript_exporter import onnx_proto_utils

        onnx_proto_utils._add_onnxscript_fn = lambda file, _: file
    for name in MODELS:
        export(name, root)


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit(__doc__)
    main(Path(sys.argv[1]))
