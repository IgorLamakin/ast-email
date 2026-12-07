# -*- coding: utf-8 -*-
"""Тесты темы письма (версия 2.10.0).

Покрывают контракт:
- у шаблона есть тема по умолчанию (default_subject), её можно создать и изменить;
- предпросмотр возвращает тему: по умолчанию из шаблона или явно переданную;
- отправка пишет тему в письмо и возвращает её в ответе;
- ранее отправленные темы попадают в GET /subjects/suggest и ищутся по началу строки.

SMTP не поднимаем: get_smtp_settings подменяется, а _send_via_smtp - заглушкой.
"""
import pytest
from fastapi.testclient import TestClient

import main

API = "/api"
PASSWORD = "SubjectPass123"
EMAIL = "subject-qa@ast-qa.ru"
DEFAULT_SUBJECT = "Для снабжения. АСУТП и КИП"


@pytest.fixture(scope="session")
def client():
    with TestClient(main.root_app) as test_client:
        yield test_client


@pytest.fixture(scope="session")
def headers(client):
    response = client.post(
        f"{API}/auth/register",
        json={"email": EMAIL, "password": PASSWORD, "full_name": "QA Subject"},
    )
    assert response.status_code == 200, response.text
    return {"Authorization": f"Bearer {response.json()['access_token']}"}


@pytest.fixture(scope="session")
def template(client, headers):
    response = client.post(
        f"{API}/templates",
        headers=headers,
        json={
            "title": "QA тема письма",
            "html_content": "<p>Привет, {{ greeting }}</p>",
            "default_subject": DEFAULT_SUBJECT,
        },
    )
    assert response.status_code == 200, response.text
    return response.json()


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


def test_template_default_subject_create_and_update(client, headers):
    created = client.post(
        f"{API}/templates",
        headers=headers,
        json={
            "title": "QA тема без значения",
            "html_content": "<p>Текст</p>",
        },
    )
    assert created.status_code == 200, created.text
    assert created.json()["default_subject"] is None

    template_id = created.json()["id"]
    updated = client.put(
        f"{API}/templates/{template_id}",
        headers=headers,
        json={"default_subject": "Новая тема по умолчанию"},
    )
    assert updated.status_code == 200, updated.text
    assert updated.json()["default_subject"] == "Новая тема по умолчанию"

    fetched = client.get(f"{API}/templates/{template_id}", headers=headers)
    assert fetched.status_code == 200, fetched.text
    assert fetched.json()["default_subject"] == "Новая тема по умолчанию"


def test_preview_returns_default_or_custom_subject(client, headers, template):
    payload = {
        "sender_email": "sender@ast-qa.ru",
        "recipient_email": "client@client-qa.ru",
        "greeting": "Иван",
        "template_id": template["id"],
    }
    default_preview = client.post(
        f"{API}/templates/{template['id']}/preview", headers=headers, json=payload
    )
    assert default_preview.status_code == 200, default_preview.text
    assert default_preview.json()["subject"] == DEFAULT_SUBJECT

    custom_preview = client.post(
        f"{API}/templates/{template['id']}/preview",
        headers=headers,
        json={**payload, "subject": "Своя тема для клиента"},
    )
    assert custom_preview.status_code == 200, custom_preview.text
    assert custom_preview.json()["subject"] == "Своя тема для клиента"


def test_send_uses_subject_and_history_suggests_it(client, headers, template, smtp):
    custom = "Для снабжения. АСУТП и КИП: декабрь"
    sent = client.post(
        f"{API}/email/send",
        headers=headers,
        json={
            "sender_email": "admin@ast-qa.ru",
            "recipient_email": "client@client-qa.ru",
            "greeting": "Иван",
            "subject": custom,
            "template_id": template["id"],
        },
    )
    assert sent.status_code == 200, sent.text
    assert sent.json()["subject"] == custom

    # Без темы используется тема шаблона по умолчанию.
    default_sent = client.post(
        f"{API}/email/send",
        headers=headers,
        json={
            "sender_email": "admin@ast-qa.ru",
            "recipient_email": "client2@client-qa.ru",
            "greeting": "Пётр",
            "template_id": template["id"],
        },
    )
    assert default_sent.status_code == 200, default_sent.text
    assert default_sent.json()["subject"] == DEFAULT_SUBJECT

    suggested = client.get(f"{API}/subjects/suggest?q=Для снабж", headers=headers)
    assert suggested.status_code == 200, suggested.text
    values = [item["value"] for item in suggested.json()]
    assert custom in values, values
    assert DEFAULT_SUBJECT in values, values
