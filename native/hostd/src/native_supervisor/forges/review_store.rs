use super::*;

impl ForgeService {
    pub(super) fn get_pr_viewed_files(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        let _guard = self
            .viewed_files_lock
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let key = viewed_files_key(&repo, pr_number);
        let store = self.read_json_map(&self.base_dir.join("review-viewed-files.json"));
        let marks = store
            .get(&key)
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_default();
        let files: Vec<Value> = marks
            .iter()
            .filter_map(|(path, fp)| {
                fp.as_str()
                    .map(|f| json!({ "path": path, "fingerprint": f }))
            })
            .collect();
        let storage = if repo.forge == ForgeKind::GitHub {
            "forge"
        } else {
            "host"
        };
        Ok(json!({ "storage": storage, "files": files }))
    }

    pub(super) fn set_pr_file_viewed(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        let path = params["path"]
            .as_str()
            .ok_or_else(|| "path is required".to_owned())?;
        let fingerprint = params["fingerprint"].as_str();
        let _guard = self
            .viewed_files_lock
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let file_path = self.base_dir.join("review-viewed-files.json");
        let mut store = self.read_json_map(&file_path);
        let key = viewed_files_key(&repo, pr_number);
        let entry = store
            .entry(key)
            .or_insert_with(|| Value::Object(Map::new()));
        if let Some(obj) = entry.as_object_mut() {
            if let Some(fp) = fingerprint {
                obj.insert(path.to_owned(), json!(fp));
            } else {
                obj.remove(path);
            }
        }
        self.write_json_map(&file_path, &store)?;
        drop(_guard);
        self.get_pr_viewed_files(params)
    }

    pub(super) fn get_pr_review_guide(&self, params: &Value) -> Result<Value, String> {
        let repo = self.require_repo(params)?;
        let pr_number = params["prNumber"]
            .as_u64()
            .ok_or_else(|| "prNumber is required".to_owned())?;
        let diff_res = self
            .get_pr_diff(params)
            .unwrap_or_else(|_| json!({ "diff": "" }));
        let diff_hash = sha256_hex(diff_res["diff"].as_str().unwrap_or("").as_bytes());
        let _guard = self
            .review_guides_lock
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let store = self.read_json_map(&self.base_dir.join("review-guides.json"));
        let key = viewed_files_key(&repo, pr_number);
        if let Some(entry) = store.get(&key)
            && let Some(guide) = entry.get("guide").filter(|g| !g.is_null())
        {
            let stale = guide["fingerprint"].as_str() != Some(diff_hash.as_str());
            return Ok(json!({
                "status": "ready",
                "guide": guide,
                "stale": stale,
                "diffHash": diff_hash,
            }));
        }
        Ok(json!({
            "status": "empty",
            "guide": Value::Null,
            "stale": false,
            "diffHash": diff_hash,
        }))
    }

    pub(super) fn write_pr_review_guide(&self, params: &Value) -> Result<Value, String> {
        // Reuse precomputed cached guide if available, otherwise return clean empty fallback.
        self.get_pr_review_guide(params)
    }

    pub(super) fn read_json_map(&self, path: &Path) -> Map<String, Value> {
        fs::read_to_string(path)
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default()
    }

    pub(super) fn write_json_map(
        &self,
        path: &Path,
        map: &Map<String, Value>,
    ) -> Result<(), String> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("Failed creating dir: {e}"))?;
        }
        let encoded =
            serde_json::to_string_pretty(&Value::Object(map.clone())).map_err(|e| e.to_string())?;
        fs::write(path, encoded).map_err(|e| format!("Failed writing state file: {e}"))
    }
}
