# Клиентский обзвон — Source of Truth

**Статус:** CRM UI + схема Firestore + Telegram notify (2026-12-01).  
**CRM live:** https://vr-lounge.github.io/-/  
**Бот:** `@vr_lounge33_bot` → `ADMIN_GROUP_ID` («VR LOUNGE | РАБОТА»)  
**Firebase:** `vr-lounge33` (Spark; Blaze без HITL не включать)  
**Репо:** `VR-Lounge/-`

---

## 1. Выбранный подход (один канон)

**Две коллекции:**

| Коллекция | Doc id | Роль |
|-----------|--------|------|
| `callPlans` | `YYYY-MM-DD` | Снимок плана на день: кто в смене и какие `taskIds` |
| `callTasks` | рекомендуется `{YYYY-MM-DD}_{phoneDigits}` | Одна задача на контакт в конкретный день |

**Почему не только поля на `clients`:** очередь дня, хвосты смены, «Взять в работу» и статусы звонка живут отдельно от профиля; `clients` обновляется при сохранении результата (ДР / мессенджеры / комментарий).

**Квота:** ≥ **5** контактов на каждого админа из `adminAssignments` на дату (main + helper). Незакрытое → `carriedFromDate` + хвост следующей смены (генерирует CRM при открытии плана; бот только уведомляет).

---

## 2. Схема документов (обязательная 1:1 для CRM и бота)

### `callPlans/{YYYY-MM-DD}`

```js
{
  date: "YYYY-MM-DD",           // = doc id
  assignments: [
    {
      adminId: string,          // id из collection admins
      adminName: string,
      taskIds: string[]         // id документов callTasks, порядок = порядок обзвона
    }
  ],
  createdAt: Timestamp | ISO,
  updatedAt: Timestamp | ISO,   // опционально
  notifiedAt: Timestamp | ISO,  // идемпотентность TG: пишет bot после send
  telegramNotifiedAt: Timestamp | ISO, // alias (бот пишет оба)
  source: "bot" | "crm" | "manual"
}
```

### `callTasks/{id}`

```js
{
  clientId: string | null,
  phoneDigits: string,          // 11 цифр, обычно 7XXXXXXXXXX
  clientName: string,
  assignedAdminId: string,
  assignedAdminName: string,
  planDate: "YYYY-MM-DD",
  status: "pending" | "done" | "no_answer" | "dead" | "callback" | "warm" | "booked" | "taken_over",
  resultNote: string,
  previousAssigneeId: string | null,
  carriedFromDate: string | null,  // YYYY-MM-DD, если хвост
  updatedAt: Timestamp | ISO,
  createdAt: Timestamp | ISO
}
```

**Статусы ↔ UI (простой язык):**

| status | Кнопка / бейдж |
|--------|----------------|
| `pending` | Ждёт звонка |
| `taken_over` | Взяли в работу |
| `done` | Дозвонились |
| `no_answer` | Не взяли |
| `dead` | Номер мёртвый |
| `callback` | Перезвонить |
| `warm` | Тёплый |
| `booked` | Запись или карта |

«Закрытые» для квоты прогресса: `done`, `no_answer`, `dead`, `callback`, `warm`, `booked`.  
Открытые (хвост): `pending`, `taken_over`.

### `clients` (обновление при сохранении результата)

Пишем по возможности из формы результата: `comments`, `birthDates`, `vkUsername`, `maxUsername`, `telegramUsername`, `updatedAt`.  
Ключ клиента — `phoneDigits` (как и раньше).

### Gift-бейдж

Если у задачи есть `phoneDigits` и в `giftCards` есть карта с `buyerPhoneDigits` совпадающим и `status` ∈ `pending|issued|partial` — в карточке задачи показать бейдж «карта».

### Смена

Источник смены: `adminAssignments/{YYYY-MM-DD}` → `mainAdminId`, `helperAdminId` → имена из `admins`.  
**CRM** создаёт/обновляет `callPlans` + `callTasks` (нарезка ≥5, хвосты, статусы).  
**Бот** читает готовый план и шлёт **одно** сообщение в группу (см. § Telegram).

---

## 3. Spark (reads)

- Только **`getDocs` / `getDoc` + кэш ~5 мин** при открытии «Клиенты» / «Обновить».
- **Запрещено:** новый вечный `onSnapshot` на `callPlans` / `callTasks` / всю базу.
- Gift lookup для бейджей: один кэшированный `getDocs(giftCards)` при загрузке плана (или reuse кэша gift-модуля), без listener.
- Не трогать: bookings live listener, split pay, зарплату в расходах, gift payroll isolation.

Отладка: `getCrmQuotaDebugState()` → поле `callPlan`.

---

## 4. UI CRM («Клиенты»)

Верх секции `#callPlanToday`:

1. Заголовок «План обзвона на сегодня»
2. Кто в смене + прогресс **X/5** на человека
3. Список карточек задач (порядок из `taskIds`)
4. Хвосты (`carriedFromDate`) помечены
5. «Взять в работу» → `taken_over` + смена assignee
6. Ссылка/панель «что сказать» (тезисы с сайта; без ночной смены / без GTA5 VR)
7. Модалка результата + ДР детей / рекомендация → `callTasks` + `clients`

Пустые состояния — человеческим языком (нет смены / план ещё не собран / квота).

---

## 5. Скрипт звонка (только подтверждённое)

Кратко в UI:

- Неон / Hit
- Квиз
- GTA 6 на PS5
- Подарочная карта к НГ
- Пакеты ДР

**Не говорить:** ночная смена; GTA 5 VR.

---

## 6. Файлы

| Файл | Роль |
|------|------|
| `call-plan.js` | UI + Firestore R/W задач (Spark-safe) |
| `index.html` | контейнер `#callPlanToday`, init модуля |
| `firestore.rules` | `callPlans`, `callTasks` — auth read/write |
| `CLIENT_CALL_PLAN_SOURCE_OF_TRUTH.md` | этот канон |
| `telegram-bot.js` | notify плана в `ADMIN_GROUP_ID` + `/callplan` (не зона CRM UI) |

---

## 7. Telegram (бот) — канон notify

**Файл:** `telegram-bot.js` (Render polling, Admin SDK). Gift/booking listeners не менять.

### Поведение

1. **Одно** сообщение на `planDate` в рабочую группу: кто на смене, кому какие контакты + хвосты (`carriedFromDate`).
2. Текст по-человечески (без жаргона CRM).
3. **Идемпотентность:** если у `callPlans/{date}` уже есть `notifiedAt` или `telegramNotifiedAt` — не слать снова, пока нет `force`.
4. После успешного `sendMessage` бот пишет оба поля: `notifiedAt` + `telegramNotifiedAt`.

### Триггеры (Spark/Render)

| Триггер | Когда |
|---------|--------|
| `setupCallPlanListener` | ~каждые 2 мин: есть `callPlans/{сегодня}` без notify → отправить; после успеха — skip в памяти до смены даты |
| `/callplan` | админ: план на сегодня в группу |
| `/callplan YYYY-MM-DD` | конкретная дата |
| `/callplan force` / `/callplan DATE force` | принудительный повтор |

Cloud Functions cron для обзвона **не** используем (Spark).

### Пример смысла сообщения

```
📞 План обзвона на вторник, 1 декабря

На смене: Яна, Даша

—— Яна ——
1. Иван · +7 (900) 123-45-67
Хвост с прошлых смен:
• Мария · +7 (900) 765-43-21 (с 30.11)

—— Даша ——
1. Оля · +7 (900) 555-66-77

Открыть в CRM: https://vr-lounge.github.io/-/
```

### Выкат

Render Web Service → `node telegram-bot.js` (`DEPLOY_RENDER.md`). После push в `main` — Manual Deploy / auto-deploy сервиса бота. Не поднимать второй polling локально (409).

---

## 8. Контракт границ

| Кто | Что |
|-----|-----|
| CRM (`call-plan.js` / UI) | очередь, ≥5, хвосты, статусы, обновление `clients` |
| Бот (`telegram-bot.js`) | `buildCallPlanMessage` + `sendCallPlanNotification` → `ADMIN_GROUP_ID` |
| Functions | не обязательны для v1 обзвона |

**CRM и bot обязаны совпадать с полями §2 без алиасов статусов.**
