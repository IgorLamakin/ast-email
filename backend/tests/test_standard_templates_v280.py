# -*- coding: utf-8 -*-
"""Тесты 8 стандартных шаблонов (версии 2.8.0 и новогодний 2.9.0).

Проверяем интеграцию согласованных HTML-макетов:
- в БД после seed ровно 8 стандартных шаблонов (7 прежних seed_key + новый
  new_year), дублей нет;
- содержимое БД совпадает с файлами backend/email_templates/*.html;
- 7-й шаблон существует, называется «АСТ — Партнёр для проектных институтов»
  и использует только плейсхолдеры из белого списка (SSTI-защита не ломается);
- 8-й шаблон - новогоднее поздравление «АСТ — С Новым 2027 годом»;
- preview для КАЖДОГО из 8 шаблонов рендерится без ошибок и подставляет данные;
- повторный seed идемпотентен, а разовый ресинк после смены версии обновляет
  те же строки, не создавая дубликатов (важно для баз пользователей 2.7.x).

Файл назван test_standard_templates_v280.py, чтобы по алфавиту идти после
existing test_regressions.py (он ожидает, что первый пользователь = админ).
"""
import hashlib
import os
import re

import pytest
from fastapi.testclient import TestClient

import main
import models
from database import SessionLocal

API = "/api"
ADMIN_EMAIL = "admin@ast-qa.ru"
ADMIN_PASSWORD = "AdminPass123"

TEMPLATES_DIR = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "email_templates"
)

# seed_key -> (файл, точный размер в байтах, ожидаемое название)
EXPECTED = {
    "general": ("template_1_general.html", 33406, "АСТ — Общий обзор компании"),
    "supplies": ("template_2_supplies.html", 42336, "АСТ — Поставка компонентов КИПиА и АСУТП"),
    "cabinets": ("template_3_cabinets.html", 39887, "АСТ — Производство и сборка шкафов"),
    "engineering": ("template_4_engineering.html", 39902, "АСТ — Инжиниринг и разработка ПО"),
    "cases": ("template_5_cases.html", 38840, "АСТ — Реализованные проекты"),
    "presentation": ("template_6_presentation.html", 61518, "АСТ — Презентация компании"),
    "design_institutes": (
        "template_7_design_institutes.html",
        42468,
        "АСТ — Партнёр для проектных институтов",
    ),
    "new_year": (
        "template_8_new_year.html",
        13588,
        "АСТ — С Новым 2027 годом",
    ),
}
NEW_SEED_KEY = "design_institutes"
# Префиксы SHA-256 из задания на интеграцию (контроль, что скопирован нужный файл).
EXPECTED_SHA_PREFIXES = {
    "template_2_supplies.html": "af60040d",
    "template_7_design_institutes.html": "f1c4f218",
}
PLACEHOLDER_RE = re.compile(r"\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}")


@pytest.fixture(scope="session")
def client():
    with TestClient(main.root_app) as test_client:
        yield test_client


@pytest.fixture(scope="session")
def admin_headers(client):
    response = client.post(
        f"{API}/auth/login", data={"username": ADMIN_EMAIL, "password": ADMIN_PASSWORD}
    )
    if response.status_code == 200:
        return {"Authorization": "Bearer " + response.json()["access_token"]}
    registered = client.post(
        f"{API}/auth/register",
        json={"email": ADMIN_EMAIL, "password": ADMIN_PASSWORD, "full_name": "QA Templates Admin"},
    )
    assert registered.status_code == 200, registered.text
    token = registered.json()["access_token"]
    me = client.get(f"{API}/auth/me", headers={"Authorization": "Bearer " + token}).json()
    assert me["role"] == "admin"
    return {"Authorization": "Bearer " + token}


def _seeded_templates():
    session = SessionLocal()
    try:
        return session.query(models.Template).filter(
            models.Template.seed_key.isnot(None)
        ).order_by(models.Template.id.asc()).all()
    finally:
        session.close()


def _file_text(filename):
    with open(os.path.join(TEMPLATES_DIR, filename), "r", encoding="utf-8") as source:
        return source.read()


def _admin_profile(client, headers):
    response = client.get(f"{API}/auth/me", headers=headers)
    assert response.status_code == 200, response.text
    return response.json()


def test_seed_creates_eight_standard_templates(client, admin_headers):
    seeded = _seeded_templates()
    assert len(seeded) == 8, [(t.seed_key, t.title) for t in seeded]
    assert {t.seed_key for t in seeded} == set(EXPECTED), "seed_key стандартных шаблонов изменились"

    # Один и тот же seed_key не должен встречаться дважды (нет дублей).
    keys = [t.seed_key for t in seeded]
    assert len(keys) == len(set(keys))

    by_key = {t.seed_key: t for t in seeded}
    # Названия 5 «нетронутых» шаблонов + нового совпадают с согласованными.
    # general/supplies в полном прогоне могут быть переименованы/сняты с публикации
    # предыдущим регрессионным тестом - для них проверяем только наличие.
    for key in ("cabinets", "engineering", "cases", "presentation", NEW_SEED_KEY, "new_year"):
        assert by_key[key].title == EXPECTED[key][2], (key, by_key[key].title)
    assert by_key["general"].title
    assert by_key["supplies"].title
    # Новый шаблон публикуется сразу, чтобы был доступен всем пользователям.
    assert by_key[NEW_SEED_KEY].status == models.TemplateStatus.PUBLISHED


def test_all_eight_template_files_exist_and_match_db():
    seeded = _seeded_templates()
    by_key = {t.seed_key: t for t in seeded}
    for key, (filename, expected_size, _title) in EXPECTED.items():
        path = os.path.join(TEMPLATES_DIR, filename)
        assert os.path.exists(path), path
        actual_size = os.path.getsize(path)
        assert actual_size == expected_size, (filename, actual_size, expected_size)
        text = _file_text(filename)
        # Содержимое БД = содержимое файла (шаблон вставлен в seed без изменений).
        assert by_key[key].html_content == text, filename
        # Контрольные SHA-256 из задания.
        prefix = EXPECTED_SHA_PREFIXES.get(filename)
        if prefix:
            digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
            assert digest.startswith(prefix), (filename, digest)


def test_new_design_institutes_template_content():
    text = _file_text(EXPECTED[NEW_SEED_KEY][0])
    assert "Партнёр для проектных институтов" in text or "проектных институтов" in text.lower()
    placeholders = set(PLACEHOLDER_RE.findall(text))
    # Белый список из main.py: ни одного неизвестного плейсхолдера (защита от SSTI).
    unknown = placeholders - set(main.SAFE_PLACEHOLDERS)
    assert not unknown, unknown
    # Новый макет персонализируется обращением, именем и контактами отправителя.
    for required in ("greeting", "full_name", "position", "company", "phone", "address",
                     "website", "sender_email", "recipient_email"):
        assert required in placeholders, required
    # Шаблон использует те же файлы-картинки/кнопки, что и остальные стандартные.
    assert "raw.githubusercontent.com" in text


def test_standard_templates_have_default_subjects():
    """2.10.0: у каждого стандартного шаблона есть тема письма по умолчанию."""
    by_key = {t.seed_key: t for t in _seeded_templates()}
    expected = {
        "general": "АСТ. Автоматизация производства под ключ",
        "supplies": "Для снабжения. АСУТП и КИП",
        "cabinets": "Для снабжения. Шкафы управления",
        "engineering": "Инжиниринг и АСУТП. Разработка ПО",
        "cases": "АСТ. Реализованные проекты",
        "presentation": "АСТ. Презентация компании",
        "design_institutes": "Для проектных институтов. АСУТП и КИП",
        "new_year": "С Новым 2027 годом!",
    }
    for seed_key, subject in expected.items():
        assert by_key[seed_key].default_subject == subject, (seed_key, by_key[seed_key].default_subject)
    # 2.11.0: у новогоднего шаблона обращение по умолчанию, а не статичная строка.
    assert by_key["new_year"].default_greeting == "Уважаемые коллеги и партнёры!"


def test_preview_renders_for_every_standard_template(client, admin_headers):
    me = _admin_profile(client, admin_headers)
    seeded = _seeded_templates()
    assert len(seeded) == 8
    preview_context = {
        "greeting": "Уважаемый Иван Иванович!",
        "sender_email": "sender@ast-qa.ru",
        "recipient_email": "client@client-qa.ru",
    }
    context = dict(preview_context)
    context.update({
        "full_name": me.get("full_name") or "",
        "position": me.get("position") or "",
        "company": me.get("company") or "",
        "phone": me.get("phone") or "",
        "address": me.get("address") or "",
        "website": me.get("website") or "",
    })
    if context["website"] and not context["website"].lower().startswith(("http://", "https://")):
        context["website"] = "https://" + context["website"]
    for template in seeded:
        response = client.post(
            f"{API}/templates/{template.id}/preview",
            headers=admin_headers,
            json={
                "sender_email": preview_context["sender_email"],
                "recipient_email": preview_context["recipient_email"],
                "greeting": preview_context["greeting"],
                "template_id": template.id,
            },
        )
        assert response.status_code == 200, (template.seed_key, response.text)
        html = response.json()["html_preview"]
        assert len(html) > 10000, template.seed_key
        # Все плейсхолдеры из белого списка подставлены: незаполненных не осталось.
        assert "{{" not in html, template.seed_key
        # Персонализация реально попала в письмо.
        assert preview_context["greeting"] in html, template.seed_key
        assert preview_context["sender_email"] in html, template.seed_key
        placeholders = set(PLACEHOLDER_RE.findall(template.html_content))
        if "recipient_email" in placeholders:
            assert preview_context["recipient_email"] in html, template.seed_key
        if "full_name" in placeholders and context["full_name"]:
            assert context["full_name"] in html, template.seed_key
        if "website" in placeholders and context["website"]:
            assert context["website"] in html, template.seed_key
        assert "localhost" not in html, template.seed_key


def test_auto_seed_is_idempotent(client, admin_headers):
    before = {t.seed_key: t.id for t in _seeded_templates()}
    main.auto_seed_templates()
    main.auto_seed_templates()
    after = {t.seed_key: t.id for t in _seeded_templates()}
    assert after == before, "повторный seed не должен создавать дубликаты или менять id"


def test_old_seed_version_resyncs_without_duplicates(client, admin_headers):
    """Пользователь 2.7.x: после обновления те же 6 писем обновляются, 7-е создаётся."""
    seeded = _seeded_templates()
    by_key = {t.seed_key: t for t in seeded}
    supplies_title_before = by_key["supplies"].title
    general_id_before = by_key["general"].id
    general_file_html = _file_text(EXPECTED["general"][0])

    session = SessionLocal()
    try:
        settings = session.query(models.AppSettings).order_by(models.AppSettings.id).first()
        assert settings is not None
        settings.seed_template_version = "2026-09-08"
        settings.presentation_seed_version = "2026-11-08"
        general = session.query(models.Template).filter(
            models.Template.seed_key == "general"
        ).first()
        general.html_content = "<p>старое содержимое из 2.7.x</p>"
        session.commit()
    finally:
        session.close()

    main.auto_seed_templates()

    seeded = _seeded_templates()
    assert len(seeded) == 8, "ресинк не должен создавать дубликаты"
    by_key = {t.seed_key: t for t in seeded}
    # Обновились те же строки (id сохранён), контент синхронизирован с файлом.
    assert by_key["general"].id == general_id_before
    assert by_key["general"].html_content == general_file_html
    # Переименование пользователем не затирается при ресинке.
    assert by_key["supplies"].title == supplies_title_before
    session = SessionLocal()
    try:
        settings = session.query(models.AppSettings).order_by(models.AppSettings.id).first()
        assert settings.seed_template_version == main.TEMPLATE_SEED_VERSION
        assert settings.presentation_seed_version == main.PRESENTATION_TEMPLATE_VERSION
    finally:
        session.close()


def test_seventh_template_created_on_old_database(client, admin_headers):
    """База без design_institutes: после старта/seed 7-й шаблон создаётся один раз."""
    session = SessionLocal()
    try:
        session.query(models.Template).filter(
            models.Template.seed_key == NEW_SEED_KEY
        ).delete(synchronize_session=False)
        settings = session.query(models.AppSettings).order_by(models.AppSettings.id).first()
        settings.seed_template_version = "2026-09-08"
        session.commit()
    finally:
        session.close()

    main.auto_seed_templates()

    seeded = [t for t in _seeded_templates() if t.seed_key == NEW_SEED_KEY]
    assert len(seeded) == 1, "7-й шаблон должен создаться ровно один раз"
    template = seeded[0]
    assert template.title == EXPECTED[NEW_SEED_KEY][2]
    assert template.status == models.TemplateStatus.PUBLISHED
    assert template.html_content == _file_text(EXPECTED[NEW_SEED_KEY][0])
    assert len(_seeded_templates()) == 8
