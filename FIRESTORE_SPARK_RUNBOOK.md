# Firestore Spark — экономия чтений (CRM)

**План:** Firebase Spark (бесплатно). **Blaze не включать** без HITL.  
**Лимит:** ~50 000 document reads / сутки на проект `vr-lounge33`.  
**CRM live:** https://vr-lounge.github.io/-/

## Что делать админам (обязательно)

1. **Одна вкладка CRM** на человека. Каждая открытая вкладка = отдельный realtime listener и отдельные reads.
2. Не держите CRM открытой на телефоне «в фоне» + на компе одновременно без нужды.
3. Второстепенные разделы (Расходы / Клиенты / Подарочные карты) **не слушаются постоянно** — жмите **«Обновить»**, когда нужны свежие данные.
4. Если видите `RESOURCE_EXHAUSTED` / «квота исчерпана» — закройте лишние вкладки и подождите сброса дневной квоты (**~11:00 МСК**, полночь Pacific ≈ UTC−8).

## Что сделано в коде (2026-11-30)

| Было | Стало |
|------|--------|
| Вечный `onSnapshot` на bookings + admins + adminAssignments + expenses + giftCards | Live snapshot **только bookings**, и только в секциях Записи / График / Финансы |
| `document` hidden — listeners продолжали жить | `visibilitychange` → **отписка**; возврат на вкладку → подписка заново |
| Все секции могли держать данные «на фоне» | **Одна активная секция** управляет listeners |
| Каждый snapshot bookings → полный `getDocs(clients)` + массовые `updateDoc` статистики | Клиенты: **кэш + getDocs по входу/«Обновить»**; статистика **только в памяти** |
| giftCards / expenses — вечный snapshot | **getDocs** при открытии раздела + кнопка «Обновить» |
| план обзвона (новое) | `callPlans`/`callTasks`: **getDoc/getDocs + кэш 5 мин** в «Клиенты»; без onSnapshot (см. `CLIENT_CALL_PLAN_SOURCE_OF_TRUTH.md`) |

## Отладка в консоли

```js
getCrmQuotaDebugState()
// ожидаемо на «Записи»: hasBookingsListener=true, hasExpensesListener=false, gift.hasRealtimeListener=false
```

Скрытая вкладка → `hasBookingsListener` должно стать `false`.

## Экономика

Landed cost оптимизации: **0 ₽** (Spark). Переход на Blaze — только осознанный HITL.
