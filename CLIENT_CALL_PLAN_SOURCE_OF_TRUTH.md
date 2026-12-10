# Клиентский обзвон — Source of Truth

**Статус:** CRM UI + генерация очереди + схема Firestore + Telegram notify (2026-12-01).  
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

**Квота:** ≥ **5** новых контактов на каждого админа из `adminAssignments` на дату (main + helper).  
Незакрытое (`pending` / `taken_over`) → хвост следующей смены (`carriedFromDate` + `previousAssigneeId`), **поверх** квоты.

**Генерация (оба контура, одна логика):** `call-plan-queue.js` → пишет `callPlans/{date}` + `callTasks`.

| Кто | Когда |
|-----|--------|
| **CRM** | Кнопка «Собрать план на сегодня»; авто при входе в «Клиенты», если плана нет (идемпотентно) |
| **Бот** | `/callplan` если плана нет — сначала собрать, потом notify; polling listener тоже `autoGenerate` |

Идемпотентность: если `callPlans/{date}` уже есть и в `assignments` есть `taskIds` — **не** пересобирать (кроме явного force / кнопки «Собрать»).  
Cooldown свежей очереди: **14 дней** после любого закрытого результата (`done` / `warm` / `booked` / `no_answer` / `callback`); `dead` — навсегда вне очереди.  
**Хвост «не отработан»** = только `pending` / `taken_over` без результата.  
`no_answer` / `callback` **не** красный хвост и не кнопка «Взять в работу» — повторный набор только через свежую квоту после cooldown.  
Штамп в `clients.comments` вида `[обзвон DD.MM.YYYY …]` (с **02.12.2026**) = контакт уже обзвонен; открытые `callTasks` того же телефона закрываются / `superseded`, в хвост не попадают.  
При переносе хвоста исходная задача → `superseded` (чтобы не плодить вечные `pending`).  
Любой сохранённый результат дня supersede’ит осиротевшие open того же `phoneDigits`.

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
  status: "pending" | "done" | "no_answer" | "dead" | "callback" | "warm" | "booked" | "taken_over" | "superseded",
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
| `superseded` | Перенесено (служебный; не в плане дня) |

**Финальные** (не в хвост; cooldown / forever): `done`, `dead`, `warm`, `booked`.  
**Retry → cooldown (не хвост)**: `no_answer`, `callback`.  
**Открытые сегодня**: `pending`, `taken_over`.  
**Carry-источники** (past open): только `pending` + `taken_over`, **кроме** телефонов с закрытым результатом / штампом `[обзвон …]` ≥ даты назначения.  
Прогресс X/5: только `done`, `booked`, `warm`, `dead`.  
Теги UI: зелёный (`taken_over`/`done`/`warm`/`booked`), жёлтый (`no_answer`/`callback`), красный (`pending`/`dead`/хвост).

### `clients` (обновление при сохранении результата)

Пишем по возможности из формы результата: `comments`, `birthDates`, `lastCallStatus`, `lastCallAt`, `phoneDead` (при `dead`), `updatedAt`.  
Ключ клиента — `phoneDigits` (как и раньше).

### Gift-бейдж

Если у задачи есть `phoneDigits` и в `giftCards` есть карта с `buyerPhoneDigits` совпадающим и `status` ∈ `pending|issued|partial` — в карточке задачи показать бейдж «карта».

### Смена

Источник смены: `adminAssignments/{YYYY-MM-DD}` → `mainAdminId`, `helperAdminId` → имена из `admins`.  
**CRM и бот** умеют создать `callPlans` + `callTasks` (нарезка ≥5, хвосты).  
После появления плана бот шлёт **одно** сообщение в группу (см. § Telegram). При пересборке `notifiedAt` / `telegramNotifiedAt` **не** затираются (merge).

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
3. Кнопка **«Собрать план на сегодня»** + «Обновить план»
4. Список карточек задач (порядок из `taskIds`)
5. Хвосты (`carriedFromDate`) помечены
6. «Взять в работу» → `taken_over` + смена assignee
7. Ссылка/панель «что сказать» (тезисы с сайта; без ночной смены / без GTA5 VR)
8. Модалка результата + ДР детей / рекомендация → `callTasks` + `clients`

Авто: при открытии «Клиенты», если смена есть и плана нет — CRM сама собирает очередь.  
Пустые состояния — человеческим языком (нет смены / план ещё не собран / квота).

---

## 5. Скрипт звонка (только подтверждённое)

В UI: панель «Как говорить по телефону» — блоки **Ты:** / **Если говорят →**, пример диалога, ссылка на карту `?autogift=1`, пакеты Старт/Хит/Макси, неон в Хите, вечер для компании, GTA 6 на PS5.

**Не говорить:** ночная смена; GTA 5 VR.

---

## 6. Файлы

| Файл | Роль |
|------|------|
| `call-plan-queue.js` | чистая нарезка очереди (CRM + bot) |
| `call-plan.js` | UI + генерация + R/W задач (Spark-safe) |
| `index.html` | контейнер `#callPlanToday`, init модуля |
| `firestore.rules` | `callPlans`, `callTasks` — auth read/write |
| `CLIENT_CALL_PLAN_SOURCE_OF_TRUTH.md` | этот канон |
| `telegram-bot.js` | генерация (если пусто) + notify в `ADMIN_GROUP_ID` + `/callplan` |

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
| `setupCallPlanListener` | ~каждые 2 мин: если плана нет — `ensureCallPlanGenerated`; затем notify; после успеха — skip в памяти до смены даты |
| `/callplan` | админ: если плана нет — собрать, затем в группу |
| `/callplan YYYY-MM-DD` | конкретная дата |
| `/callplan force` / `/callplan DATE force` | принудительный повтор notify (не пересборка очереди) |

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
| Очередь (`call-plan-queue.js`) | нарезка ≥5 + хвосты (единый алгоритм) |
| CRM (`call-plan.js` / UI) | генерация + статусы + обновление `clients` |
| Бот (`telegram-bot.js`) | генерация если пусто + `buildCallPlanMessage` + notify → `ADMIN_GROUP_ID` |
| Functions | не обязательны для v1 обзвона |

**CRM и bot обязаны совпадать с полями §2 без алиасов статусов.**
