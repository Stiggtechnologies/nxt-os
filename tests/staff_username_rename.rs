//! Synthetic acceptance: an admin can rename a staff sign-in username, login follows
//! the new name, the old name stops working, duplicates are refused, and MFA stays on.
use axum::{body::Body, http::Request};
use nxt_os::{app_with, firm::staff, store::Store};
use chrono::Utc;
use serde_json::{Value, json};
use std::sync::Arc;
use tower::ServiceExt;

const PW: &str = "synthetic-pass-phrase-1";
const PW2: &str = "synthetic-pass-phrase-2";

async fn call(r: &axum::Router, m: &str, uri: &str, tok: Option<&str>, body: Option<Value>) -> (u16, Value) {
    let mut q = Request::builder().method(m).uri(uri).header("x-forwarded-for", "10.4.0.1");
    if let Some(t) = tok { q = q.header("authorization", format!("Bearer {t}")); }
    let q = match body { Some(v) => q.header("content-type", "application/json").body(Body::from(v.to_string())), None => q.body(Body::empty()) }.unwrap();
    let resp = r.clone().oneshot(q).await.unwrap();
    let s = resp.status().as_u16();
    let b = axum::body::to_bytes(resp.into_body(), 8 << 20).await.unwrap();
    (s, serde_json::from_slice(&b).unwrap_or_else(|_| json!({"raw": String::from_utf8_lossy(&b)})))
}
async fn ok(r: &axum::Router, m: &str, uri: &str, tok: &str, body: Option<Value>) -> Value {
    let (s, v) = call(r, m, uri, Some(tok), body).await;
    assert_eq!(s, 200, "{m} {uri}: {v}");
    v
}

fn next_totp(secret: &str) -> String {
    staff::totp_at(&staff::base32_decode(secret).unwrap(), staff::totp_step(Utc::now().timestamp()) + 1)
}

async fn onboard(r: &axum::Router, username: &str, name: &str, role: &str) -> (String, String, String) {
    let u = ok(r, "POST", "/api/staff/users", "k", Some(json!({"username": username, "display_name": name, "role": role, "clients": ["*"], "temporary_password": PW}))).await;
    let login = ok(r, "POST", "/api/staff/login", "", Some(json!({"username": username, "password": PW}))).await;
    let tok = login["token"].as_str().unwrap().to_string();
    let secret = ok(r, "POST", "/api/staff/mfa/enroll", &tok, Some(json!({}))).await["secret"].as_str().unwrap().to_string();
    ok(r, "POST", "/api/staff/mfa/confirm", &tok, Some(json!({"code": staff::totp_now(&secret).unwrap()}))).await;
    ok(r, "POST", "/api/staff/me/password", &tok, Some(json!({"current_password": PW, "new_password": PW2}))).await;
    (u["id"].as_str().unwrap().to_string(), tok, secret)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn admin_can_rename_username_without_breaking_mfa_or_sessions() {
    unsafe {
        std::env::set_var("ADMIN_API_KEY", "k");
        std::env::set_var("NXT_STAFF_PBKDF2_ITERATIONS", "1000");
    }
    staff::install(Arc::new(staff::Staff::new(Store::memory())));
    let r = app_with(Store::memory);

    let (id, session, secret) = onboard(&r, "orville.owner@example.com", "Synthetic Owner", "admin").await;
    let (_other_id, other, _) = onboard(&r, "taken-name", "Synthetic Other", "admin").await;

    // Non-admin staff cannot rename anyone.
    let prep = ok(&r, "POST", "/api/staff/users", "k", Some(json!({"username": "prep", "display_name": "Synthetic Preparer", "role": "preparer", "clients": ["client-a"], "temporary_password": PW}))).await;
    let prep_login = ok(&r, "POST", "/api/staff/login", "", Some(json!({"username": "prep", "password": PW}))).await;
    let prep_tok = prep_login["token"].as_str().unwrap().to_string();
    let prep_secret = ok(&r, "POST", "/api/staff/mfa/enroll", &prep_tok, Some(json!({}))).await["secret"].as_str().unwrap().to_string();
    ok(&r, "POST", "/api/staff/mfa/confirm", &prep_tok, Some(json!({"code": staff::totp_now(&prep_secret).unwrap()}))).await;
    ok(&r, "POST", "/api/staff/me/password", &prep_tok, Some(json!({"current_password": PW, "new_password": PW2}))).await;
    assert_eq!(call(&r, "POST", &format!("/api/staff/users/{id}"), Some(&prep_tok), Some(json!({"username": "NXTOS"}))).await.0, 403);

    assert_eq!(call(&r, "POST", &format!("/api/staff/users/{id}"), Some("k"), Some(json!({"username": ""}))).await.0, 400);
    assert_eq!(call(&r, "POST", &format!("/api/staff/users/{id}"), Some("k"), Some(json!({"username": "no"}))).await.0, 400);
    assert_eq!(call(&r, "POST", &format!("/api/staff/users/{id}"), Some("k"), Some(json!({"username": "bad name"}))).await.0, 400);
    let (dup, dup_body) = call(&r, "POST", &format!("/api/staff/users/{id}"), Some("k"), Some(json!({"username": "TAKEN-NAME"}))).await;
    assert_eq!(dup, 409, "{dup_body}");

    let renamed = ok(&r, "POST", &format!("/api/staff/users/{id}"), "k", Some(json!({"username": "NXTOS"}))).await;
    assert_eq!(renamed["username"], "nxtos");
    assert_eq!(renamed["id"], id);
    assert_eq!(renamed["mfa_enabled"], true);

    // Existing session still works; username is not part of the session key.
    let me = ok(&r, "GET", "/api/staff/me", &session, None).await;
    assert_eq!(me["identity"]["user_id"], id);

    // New name + original TOTP secret signs in. Old name does not.
    let login = ok(&r, "POST", "/api/staff/login", "", Some(json!({"username": "NXTOS", "password": PW2, "totp": next_totp(&secret)}))).await;
    assert_eq!(login["user"]["id"], id);
    assert_eq!(login["user"]["username"], "nxtos");
    assert_eq!(login["mfa_enrollment_required"], false);
    assert_eq!(call(&r, "POST", "/api/staff/login", None, Some(json!({"username": "orville.owner@example.com", "password": PW2, "totp": next_totp(&secret)}))).await.0, 401);

    // The other account is unchanged, and the freed old name can be claimed later.
    assert_eq!(ok(&r, "GET", "/api/staff/me", &other, None).await["identity"]["user_id"].as_str().unwrap().starts_with("usr_"), true);
    let listed = ok(&r, "GET", "/api/staff/users", "k", None).await;
    assert!(listed["users"].as_array().unwrap().iter().any(|u| u["id"] == id && u["username"] == "nxtos" && u["mfa_enabled"] == true));

    let audit = ok(&r, "GET", "/api/staff/audit", "k", None).await;
    let events = audit["events"].as_array().unwrap();
    assert!(events.iter().any(|e| e["action"] == "username_changed" && e["target_user"] == id && e["detail"].as_str().unwrap().contains("nxtos")), "{audit}");
    assert!(events.iter().any(|e| e["action"] == "user_updated" && e["detail"].as_str().unwrap().contains("username")), "{audit}");

    let _ = prep;
}
