# Cohere Transcribe 2 Nano (ONNX)

Original model and word alignment heads by Cohere Labs, released under the Apache License 2.0.
[Cohere Transcribe 2 Nano](https://huggingface.co/CohereLabs/cohere-transcribe-2.0-nano/tree/1ea4724e9732ff393f54a14063c70fe1641fd6a6)

The encoder and cross-attention cache initializer use symmetric 4-bit matrix weights in blocks of 128. The merged INT8 decoder is from Masterx’s Apache-2.0 ONNX conversion. Its external weights have been renamed and compressed losslessly.
[Masterx’s decoder](https://huggingface.co/Masterx/cohere-transcribe-2.0-nano-ONNX/tree/1633bbcfa5c916732cf353734d0ef713ccdb203d)

The optional timestamp encoder exposes intermediate states for the original alignment heads. Word segmentation and boundary refinement follow the Hugging Face Transformers implementation for Cohere ASR V2, distributed under the Apache License 2.0.
[Transformers implementation](https://github.com/huggingface/transformers/tree/8834a25df285a8ff015437cc80ec5f5985e32f17/src/transformers/models/cohere_asr_v2)
