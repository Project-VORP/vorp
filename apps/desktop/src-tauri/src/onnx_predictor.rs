//! On-device ONNX inference for the intent predictor (v0.8.9).
//!
//! Runtime: `tract-onnx` — pure Rust, no prebuilt C++ binary, so it
//! sidesteps the MSVC link failure that forced `ort` out in v0.8.7
//! (see project_ort_link_trap memory). Op support is narrower than
//! full onnxruntime but covers the intent predictor's graph (Gemm /
//! Relu / Sigmoid / Dropout-as-identity-at-inference).
//!
//! Loads a model exported from tools/models/training/train_intent.py
//! (or export_test_model.py) at <config>/vorp/models/intent_predictor.onnx.
//! Absent or unloadable → JS predictor falls back to the heuristic.
//!
//! Input contract (matches tools/models/intent_predictor.py):
//!   file_emb:      [1, 384]
//!   recipient_emb: [1, 64]
//!   hand_features: [1, 7]
//! Output: logit [1] (we sigmoid it here → probability).
//!
//! tract feeds inputs POSITIONALLY in ONNX graph order. The Python
//! export passes (file_emb, recipient_emb, hand_features) as the args
//! tuple, so graph order == that order; we build the run() tvec in the
//! same order.

use std::path::PathBuf;
use std::sync::Mutex;

use tract_onnx::prelude::*;

const FILE_EMB_DIM:      usize = 384;
const RECIPIENT_EMB_DIM: usize = 64;
const HAND_FEATURE_DIM:  usize = 7;

type RunnableModel = SimplePlan<TypedFact, Box<dyn TypedOp>, Graph<TypedFact, Box<dyn TypedOp>>>;

static MODEL: Mutex<Option<RunnableModel>> = Mutex::new(None);

fn model_path() -> Result<PathBuf, String> {
    let dir = dirs::config_dir()
        .ok_or_else(|| "config dir unavailable".to_string())?
        .join("vorp")
        .join("models");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("intent_predictor.onnx"))
}

/// Load (or no-op if already loaded). Returns true if a model is
/// resident after this call. Fixes the three input shapes so tract can
/// fully optimize the plan.
#[tauri::command]
pub fn onnx_predictor_load() -> Result<bool, String> {
    {
        let guard = MODEL.lock().map_err(|e| e.to_string())?;
        if guard.is_some() {
            return Ok(true);
        }
    }
    let path = model_path()?;
    if !path.is_file() {
        return Ok(false);
    }
    let model = tract_onnx::onnx()
        .model_for_path(&path)
        .map_err(|e| format!("model_for_path: {e}"))?
        .with_input_fact(0, f32::fact([1, FILE_EMB_DIM]).into())
        .map_err(|e| format!("input fact 0: {e}"))?
        .with_input_fact(1, f32::fact([1, RECIPIENT_EMB_DIM]).into())
        .map_err(|e| format!("input fact 1: {e}"))?
        .with_input_fact(2, f32::fact([1, HAND_FEATURE_DIM]).into())
        .map_err(|e| format!("input fact 2: {e}"))?
        .into_optimized()
        .map_err(|e| format!("optimize: {e}"))?
        .into_runnable()
        .map_err(|e| format!("into_runnable: {e}"))?;
    let mut guard = MODEL.lock().map_err(|e| e.to_string())?;
    *guard = Some(model);
    Ok(true)
}

#[tauri::command]
pub fn onnx_predictor_loaded() -> Result<bool, String> {
    Ok(MODEL.lock().map_err(|e| e.to_string())?.is_some())
}

/// Raw contents of the training sidecar (intent_predictor.meta.json) that
/// train_intent.py writes next to the .onnx. It carries the learned
/// per-friend recipient-embedding table — without it JS can only build 1
/// of the model's 3 inputs, which is why the ONNX path sat dead through
/// v0.8.x. None when absent (model not trained / meta not copied); JS
/// validates the schema and falls back to the classifier chain.
#[tauri::command]
pub fn onnx_predictor_meta() -> Result<Option<String>, String> {
    let path = model_path()?.with_file_name("intent_predictor.meta.json");
    if !path.is_file() {
        return Ok(None);
    }
    std::fs::read_to_string(&path).map(Some).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn onnx_predictor_unload() -> Result<(), String> {
    *MODEL.lock().map_err(|e| e.to_string())? = None;
    Ok(())
}

/// Score one (file, recipient) pair → sigmoided probability in [0, 1].
#[tauri::command]
pub fn onnx_predictor_score(
    file_emb: Vec<f32>,
    recipient_emb: Vec<f32>,
    hand_features: Vec<f32>,
) -> Result<f32, String> {
    if file_emb.len() != FILE_EMB_DIM {
        return Err(format!("file_emb expected {FILE_EMB_DIM}, got {}", file_emb.len()));
    }
    if recipient_emb.len() != RECIPIENT_EMB_DIM {
        return Err(format!("recipient_emb expected {RECIPIENT_EMB_DIM}, got {}", recipient_emb.len()));
    }
    if hand_features.len() != HAND_FEATURE_DIM {
        return Err(format!("hand_features expected {HAND_FEATURE_DIM}, got {}", hand_features.len()));
    }

    let guard = MODEL.lock().map_err(|e| e.to_string())?;
    let model = guard.as_ref().ok_or_else(|| "no model loaded".to_string())?;

    let file_t: Tensor = tract_ndarray::Array2::from_shape_vec((1, FILE_EMB_DIM), file_emb)
        .map_err(|e| format!("file_emb shape: {e}"))?.into();
    let rec_t: Tensor = tract_ndarray::Array2::from_shape_vec((1, RECIPIENT_EMB_DIM), recipient_emb)
        .map_err(|e| format!("recipient_emb shape: {e}"))?.into();
    let hand_t: Tensor = tract_ndarray::Array2::from_shape_vec((1, HAND_FEATURE_DIM), hand_features)
        .map_err(|e| format!("hand_features shape: {e}"))?.into();

    let result = model
        .run(tvec!(file_t.into(), rec_t.into(), hand_t.into()))
        .map_err(|e| format!("inference: {e}"))?;

    let logit_view = result[0]
        .to_array_view::<f32>()
        .map_err(|e| format!("extract logit: {e}"))?;
    let logit = *logit_view.iter().next().ok_or_else(|| "empty logit".to_string())?;

    let prob = if logit >= 0.0 {
        1.0 / (1.0 + (-logit).exp())
    } else {
        let e = logit.exp();
        e / (1.0 + e)
    };
    Ok(prob)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// End-to-end: load the exported test model and score it. This is the
    /// check `ort` could never pass — it verifies tract actually LINKS and
    /// can execute the intent predictor's full graph (Gemm/Relu/Sigmoid),
    /// not just that the crate compiles. Skipped (not failed) when no model
    /// is present, since the model lives at the user's APPDATA path rather
    /// than in the repo. Run `python tools/models/export_test_model.py` first
    /// to populate it.
    #[test]
    fn loads_and_scores_exported_model() {
        let path = match model_path() {
            Ok(p) => p,
            Err(e) => {
                eprintln!("skip: model_path unavailable: {e}");
                return;
            }
        };
        if !path.is_file() {
            eprintln!("skip: no model at {} (run export_test_model.py)", path.display());
            return;
        }

        assert!(onnx_predictor_load().expect("load"), "model should be resident after load");
        assert!(onnx_predictor_loaded().expect("loaded"));

        // All-ones hand features mirrors the onnxruntime sanity feed in
        // export_test_model.py; we only assert the output is a valid
        // probability, since exact logits depend on the random training seed.
        let prob = onnx_predictor_score(
            vec![0.0; FILE_EMB_DIM],
            vec![0.0; RECIPIENT_EMB_DIM],
            vec![1.0; HAND_FEATURE_DIM],
        )
        .expect("score");
        assert!(prob.is_finite(), "prob must be finite, got {prob}");
        assert!((0.0..=1.0).contains(&prob), "prob out of range: {prob}");

        // Shape mismatches must be rejected, not silently truncated.
        assert!(onnx_predictor_score(vec![0.0; 1], vec![0.0; RECIPIENT_EMB_DIM], vec![1.0; HAND_FEATURE_DIM]).is_err());

        onnx_predictor_unload().expect("unload");
        assert!(!onnx_predictor_loaded().expect("loaded after unload"));
    }
}
