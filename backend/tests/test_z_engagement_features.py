# -*- coding: utf-8 -*-
"""Тесты обращения по умолчанию, стоп-листа и отслеживания прочтения (2.11.0).

Файл назван test_z_*, чтобы идти после test_regressions.py: там регистрируется
администратор, от имени которого проверяются аналитика и настройки.
SMTP не поднимается: get_smtp_settings и _send_via_smtp подменяются.
"""
import pytest
from fastapi.testclient import TestClient

import main
import models
from database import SessionLocal

API = "/api"
ADMIN_EMAIL = "admin@ast-qa.ru"
ADMIN_PASSWORD = "AdminPass123"
DEFAULT_GREETING = "Уважаемые коллеги и партнёры!"
BLOCKED_EMAIL = "blocked-client@client-qa.ru"
TRACKED_EMAIL = "tracked-client@client-qa.ru"


@pytest.fixture(scope="session")
def client():
    with TestClient(main.root_app) as test_client:
        yield test_client


@pytest.fixture(scope="session")
def admin_headers(client):
    login = client.post(f"{API}/auth/login", data={"username": ADMIN_EMAIL, "password": ADMIN_PASSWORD})
    if login.status_code == 200:
        return {"Authorization": "Bearer " + login.json()["access_token"]}
    registered = client.post(
        f"{API}/auth/register",
        json={"email": ADMIN_EMAIL, "password": ADMIN_PASSWORD, "full_name": "QA Engagement Admin"},
    )
    assert registered.status_code == 200, registered.text
    return {"Authorization": "Bearer " + registered.json()["access_token"]}


@pytest.fixture
def smtp(monkeypatch):
    monkeypatch.setattr(main, "get_smtp_settings", lambda db: {
        "host": "smtp.ast-qa.ru",
        "port": 465,
        "user": "robot@ast-qa.ru",
        "password": "SuperSecret",
        "from": "robot@ast-qa.ru",
    })
    monkeypatch.setattr(main, "_send_via_smtp", lambda *args, **kwargs: None)


@pytest.fixture(scope="session")
def template(client, admin_headers):
    response = client.post(
        f"{API}/templates",
        headers=admin_headers,
        json={
            "title": "QA обращение и tracking",
            "html_content": "<p>{{ greeting }}</p><p>Текст письма</p>",
            "default_subject": "QA тема",
            "default_greeting": DEFAULT_GREETING,
        },
    )
    assert response.status_code == 200, response.text
    return response.json()


def _log_for(recipient):
    session = SessionLocal()
    try:
        return session.query(models.EmailLog).filter(
            models.EmailLog.recipient_email == recipient
        ).order_by(models.EmailLog.id.desc()).first()
    finally:
        session.close()


def test_template_default_greeting_create_and_update(client, admin_headers, template):
    assert template["default_greeting"] == DEFAULT_GREETING

    created = client.post(
        f"{API}/templates",
        headers=admin_headers,
        json={"title": "QA без обращения", "html_content": "<p>Текст</p>"},
    )
    assert created.status_code == 200, created.text
    assert created.json()["default_greeting"] is None

    updated = client.put(
        f"{API}/templates/{created.json()['id']}",
        headers=admin_headers,
        json={"default_greeting": "Добрый день!"},
    )
    assert updated.status_code == 200, updated.text
    assert updated.json()["default_greeting"] == "Добрый день!"


def test_send_blocked_for_unsubscribed_address(client, admin_headers, template, smtp):
    created = client.post(
        f"{API}/unsubscribes",
        headers=admin_headers,
        json={"email": BLOCKED_EMAIL, "reason": "QA отписка"},
    )
    assert created.status_code == 200, created.text
    unsubscribe_id = created.json()["id"]

    try:
        status = client.get(
            f"{API}/subscribers/status?email={BLOCKED_EMAIL}", headers=admin_headers
        )
        assert status.status_code == 200, status.text
        assert status.json()["unsubscribed"] is True

        blocked = client.get(f"{API}/subscribers/blocked", headers=admin_headers)
        assert blocked.status_code == 200, blocked.text
        assert BLOCKED_EMAIL in blocked.json()["emails"]

        sent = client.post(
            f"{API}/email/send",
            headers=admin_headers,
            json={
                "sender_email": "admin@ast-qa.ru",
                "recipient_email": BLOCKED_EMAIL,
                "greeting": DEFAULT_GREETING,
                "template_id": template["id"],
            },
        )
        assert sent.status_code == 400, sent.text
        assert "отписался" in sent.json()["detail"]

        analytics = client.get(f"{API}/analytics", headers=admin_headers)
        assert analytics.status_code == 200, analytics.text
        payload = analytics.json()
        assert payload["unsubscribed_count"] >= 1
        assert any(item["normalized_email"] == BLOCKED_EMAIL for item in payload["unsubscribes"])
    finally:
        client.delete(f"{API}/unsubscribes/{unsubscribe_id}", headers=admin_headers)


def test_tracking_pixel_marks_email_as_read(client, admin_headers, template, smtp):
    settings = client.put(
        f"{API}/settings",
        headers=admin_headers,
        json={"public_base_url": "https://mail.example.test"},
    )
    assert settings.status_code == 200, settings.text
    assert settings.json()["public_base_url"] == "https://mail.example.test"

    sent = client.post(
        f"{API}/email/send",
        headers=admin_headers,
        json={
            "sender_email": "admin@ast-qa.ru",
            "recipient_email": TRACKED_EMAIL,
            "greeting": DEFAULT_GREETING,
            "template_id": template["id"],
        },
    )
    assert sent.status_code == 200, sent.text

    log = _log_for(TRACKED_EMAIL)
    assert log is not None
    assert log.tracking_token, "у письма должен быть токен прочтения"
    assert log.opened_at is None

    pixel = client.get(f"{API}/track/open/{log.tracking_token}.gif")
    assert pixel.status_code == 200, pixel.text
    assert pixel.headers["content-type"].startswith("image/gif")

    analytics = client.get(f"{API}/analytics", headers=admin_headers)
    assert analytics.status_code == 200, analytics.text
    payload = analytics.json()
    assert payload["opened_count"] >= 1
    row = next(item for item in payload["logs"] if item["recipient_email"] == TRACKED_EMAIL)
    assert row["tracked"] is True
    assert row["opened_at"] is not None
    assert row["open_count"] >= 1

    # Без публичного адреса tracking не включается: письмо уходит без пикселя.
    cleared = client.put(
        f"{API}/settings", headers=admin_headers, json={"public_base_url": ""}
    )
    assert cleared.status_code == 200, cleared.text
    plain_email = "plain-client@client-qa.ru"
    plain = client.post(
        f"{API}/email/send",
        headers=admin_headers,
        json={
            "sender_email": "admin@ast-qa.ru",
            "recipient_email": plain_email,
            "greeting": "",
            "template_id": template["id"],
        },
    )
    assert plain.status_code == 200, plain.text
    assert _log_for(plain_email).tracking_token is None
