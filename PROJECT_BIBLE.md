# Nomada (Chrome Extension) - Project Bible

_Ранее называлось wooPortal: ключ хранилища (`wooportal-data`) и тип `WooPortalData` сохранены ради совместимости._

## Обзор архитектуры
Nomada — расширение Chrome (Manifest V3) на TypeScript + Vite. Одна кнопка: трафик идёт через выбранный прокси, а геолокация, таймзона и язык браузера автоматически подстраиваются под местоположение выходного IP прокси. Когда выключено — попап показывает реальное местоположение. Чистый TypeScript/DOM, D3 для глобуса, без фреймворков.

**Без `chrome.debugger`:** подмена делается скриптом в мире страницы, поэтому Chrome не показывает баннер «расширение отлаживает браузер».

## Chrome, Firefox и Safari
Одна кодовая база, платформа выбирается при сборке: `TARGET=firefox` → `dist-firefox/` (`manifest.firefox.json`), `TARGET=safari` → `dist-safari/` (`manifest.safari.json`), по умолчанию Chrome → `dist/` (`manifest.json`); константа `__TARGET__` (`vite.target.ts`) вырезает код других браузеров из бандла. Тесты собираются как Chrome; Firefox- и Safari-пути проверяются через параметры и модули `firefox-proxy.ts` / `safari-proxy.ts`. Подробности — `docs/superpowers/specs/2026-10-29-firefox-port-design.md` и `docs/superpowers/specs/2026-11-25-safari-port-design.md`, сборка для рецензентов AMO — `BUILD.md`.
- Фон: Chrome — service worker (`es`); Firefox — фоновая страница (`background.scripts`); Safari — service worker (`iife`).
- Маршрутизация: Chrome — `chrome.proxy.settings` (fixed_servers / PAC); Firefox — `proxy.onRequest` (`firefox-proxy.ts`); Safari — `sendNativeMessage` (`safari-proxy.ts`) → `SafariWebExtensionHandler` → `NEPacketTunnelProvider` (`safari/NomadaCore/Sources/NomadaCore/ProxyRelay.swift`, локальный HTTP/CONNECT → HTTP/HTTPS/SOCKS5 релей на `Network.framework`, PAC через `NEProxySettings.proxyAutoConfigurationURL`).
- SOCKS5 с логином работает в Firefox и Safari (`SOCKS_LOGIN` в `src/lib/platform.ts`).
- Проверка Auto: Chrome — временный PAC; Firefox — `onRequest` (`probe-state.ts`); Safari — `ProxyProbe.swift` через эфемерный `ProxyRelay`, не затрагивая активный туннель.
- Конфиг подмены для content scripts: Chrome — `storage.session` (+ `setAccessLevel`), Firefox и Safari — `storage.local`.
- Firefox и Safari дают отозвать доступ ко всем сайтам: без него Nomada не включается, при отзыве выключается, попап предлагает «Allow».
- Нативный Xcode-проект (macOS 13.3+ и iOS 16.4+) генерируется из `safari/Nomada/project.yml` (`npm run generate:safari`), ресурсы синхронизируются `npm run build:safari`, `DEVELOPMENT_TEAM` задаётся в `safari/Config/Local.xcconfig` (см. `Local.xcconfig.example`).

## Структура директорий
- `/src/background/` — Service Worker: состояние, прокси, поиск места по IP, управление подменой.
  - `index.ts` — `commit()` (все переходы состояния), действия, сообщения, авторизация прокси.
  - `proxy.ts` — `buildProxyConfig()` / `applyProxy()` + политика WebRTC.
  - `places.ts` — поиск места по IP через ipwho.is (из SW; для прокси — с проверкой обхода и запасным запросом из вкладки).
  - `detect.ts` — автоопределение типа прокси (`DETECT_PROXY`): по очереди HTTP → SOCKS5 → HTTPS через временный PAC, который пускает через кандидата только запрос к ipwho.is; остальной трафик идёт прежним маршрутом, после проверки восстанавливается сохранённая настройка.
  - `spoof.ts` — включает/выключает подмену: конфиг в `storage.session`, правило DNR для `Accept-Language`, регистрация content scripts. Место прокси передаётся набором файлов `place/N.js` перед `spoof-bridge.js`; id скриптов идут по алфавиту, потому что Chrome запускает их в порядке id.
  - `icon.ts` — иконка и badge.
- `/src/content/` — скрипты страниц (регистрируются только пока Nomada включена).
  - `spoof-main.ts` (мир MAIN, document_start, все фреймы) — подменяет `Date`, `Intl`, `toLocale*`, `navigator.language(s)`, геолокацию; патчит iframe того же origin при доступе к `contentWindow`.
  - `spoof-main-entry.ts` — точка сборки `spoof-main.js`: без экспортов, иначе бандл оставит их странице в глобале `spoof_main` (следит `tests/content-bundles.test.ts`).
  - `spoof-bridge.ts` (изолированный мир) — передаёт конфиг странице событиями: сразу — таймзону и язык из файлов `place/N.js` (до первого скрипта страницы), затем полный конфиг с координатами из `storage.session`; при изменении конфига обновляет открытые вкладки без перезагрузки. Имя этих событий случайное: его сообщает `nomada:key`, единственное событие с постоянным именем, до первого скрипта страницы, иначе сайт мог бы прислать своё событие и выключить подмену. По той же причине `spoof-main` принимает конфиг только встроенными функциями, взятыми до скриптов страницы (следит `tests/content-bundles.test.ts`). Safari не гарантирует порядок скриптов из разных миров, поэтому там `spoof-main` ещё и сам один раз запрашивает ключ (`nomada:ready`); копии моста от прошлых регистраций делят один ключ через глобал своего мира, и решает последняя.
  - `tz.ts` — математика таймзон на оригинальных `Date`/`Intl` (покрыта тестами).
  - `natives.ts` — встроенные функции, взятые до скриптов страницы. Подмены вызывают только их: всё, что ищется позже (`fn.call`, `for…of`, `Number.isNaN`, поля обычного `{}`), страница может заменить и достать настоящую таймзону. Проверяет `tests/spoof-hardening.test.ts`.
- `/src/popup/` — попап: свитч, точечный глобус (`globe.ts`) с дугой «реальное место → прокси», место/время/язык/IP, выбор прокси.
- `/src/options/` — управление профилями прокси в стиле попапа: список карточек со статусом выбранного прокси (Active / Connecting… / Selected + место выхода) и диалог `<dialog>` добавления/редактирования. Тип по умолчанию — Auto: при сохранении background определяет рабочий тип, пустое имя заменяется городом выхода. Вместо цвета профиля карточки показывают флаг страны выхода, рамка — цвета флага (у выбранной — в полную силу).
  - `parse.ts` — разбор строки прокси при вставке (`host:port:user:pass`, `user:pass@host:port`, `socks5://…`, URL PAC-скрипта и др.).
  - `validate.ts` — проверка формы; ошибка привязана к полю (`{ field, message }`).
- Галерея публичных прокси на странице настроек (только Chrome и Firefox: из сборки для Safari её вырезают `PUBLIC_GALLERY` в `platform.ts` и `vite.config.options.ts`, потому что версия для App Store не должна давать готовые прокси; тексты для магазина — `APP_STORE_LISTING.md`; `src/options/gallery.ts`, `src/lib/public-proxies.ts`): список из TheSpeedX/SOCKS-List проверяет GitHub Actions (`.github/workflows/proxy-list.yml` → `tools/proxy-list/`) раз в 6 часов — подключение через каждый адрес к api.ipify.org, страна выхода по офлайн-базе DB-IP Lite — и публикует `proxies.json` в ветке `proxy-list`; страница скачивает его (кэш 3 часа в `storage.local`). «Add» сохраняет прокси с `tags: ['public']` (бейдж «Public»), «Use» ещё и включает Nomada через него.
- Failover (`src/background/failover.ts`, спецификация `docs/superpowers/specs/2026-10-30-failover-design.md`): при ошибке прокси Nomada проверяет его и переходит к следующему в порядке пользователя, прокси и место меняются вместе. Это не multi-hop: трафик всегда идёт через один прокси. Если молчат все — Nomada остаётся включённой, запросы заблокированы (`failover.exhausted`), реальный IP не раскрывается; выйти напрямую можно только кнопкой Direct.
- `/src/styles/tokens.css` — общие токены дизайна (цвета светлой/тёмной темы, радиусы, шрифты) для попапа и настроек.
- `/src/styles/flags.css` + `/public/fonts/TwemojiCountryFlags.woff2` — флаги-эмодзи встроенным шрифтом Twemoji (CC-BY 4.0, см. `public/fonts/LICENSE.md`), чтобы они были и на Windows.
- `/src/lib/place-files.ts` + `time-zones.ts` — как место прокси попадает к первым скриптам страницы: `registerContentScripts` принимает только файлы, поэтому таймзона и язык закодированы тем, какие из 34 файлов `place/N.js` (биты) запускаются; файлы создаёт `vite.config.content.ts`.
- `/src/lib/` — `storage.ts`, `storage-migration.ts`, `state.ts` (что сейчас активно), локали стран, иконки, HTML-экранирование, `flags.ts` (эмодзи флага, основной цвет флага по пикселям canvas с кешем в `localStorage`).
- `/store-assets/` — картинки для Chrome Web Store (в расширение не попадают).

## Модель и потоки данных
- `WooPortalData`: `enabled`, `profiles`, `activeProfileId`, `realPlace`, `proxyPlace` (с `profileId`). ON возможен только с выбранным прокси.
- `ProxyProfile.exitCountry` — страна выходного IP, запоминается при проверке Auto и при каждом поиске места активного прокси (`withProxyPlace`); стирается, если вручную сменить сервер. Поле `color` больше не показывается.
- Включение: `commit(enabled)` → `applyProxy` → `lookupProxyPlace()` → `commit(proxyPlace)` → `applySpoof(config)`. Если прокси не отвечает — Nomada выключается и показывает причину.
- Любое изменение идёт через `commit(update)`: чистая функция над свежим состоянием → запись → Chrome приводится в соответствие только там, где что-то изменилось. Коммиты сериализованы.
- При `onStartup`/`onInstalled` всё переприменяется: Chrome сбрасывает session-правила, `storage.session` и незарегистрированные скрипты.
- Места кэшируются на 10 минут (прокси может менять выходной IP).
- Сообщения: `GET_STATE`, `REFRESH_PLACE`, `ENABLE`, `DISABLE`, `SELECT_PROFILE`, `PROFILES_CHANGED`, `DETECT_PROXY`.
- Проверка прокси (`DETECT_PROXY`) идёт в той же очереди, что и `commit()`; поиск места ждёт, пока очередь освободится, чтобы запрос не ушёл через проверяемый прокси.

## Известные ограничения
- Подмена на уровне JS: продвинутые сайты могут её обнаружить.
- Если таймзоны прокси нет в `src/lib/time-zones.ts`, первые миллисекунды страница видит UTC и en-US (не реальные значения), затем место прокси.
- Окно iframe с `src`, который ещё не загрузился, видно странице через `window[n]` с реальными значениями; в старых Safari без `matchOriginAsFallback` то же самое с `about:blank` (через `contentWindow` — уже подменённые). Обработчики, которые страница успела повесить на такое окно, слышат в нём и `nomada:key`; на другие окна это не влияет.
- После перезапуска браузера вкладки, открытые до `onStartup`, загружаются без подмены, пока их не перезагрузить.
- Web Workers страницы видят реальную таймзону.
- `getCurrentPosition` сохраняет настоящий запрос разрешения; при отказе пользователя отдаёт отказ.

## Скрипты (package.json)
- `npm run build` — typecheck + сборка background, content scripts, popup и options в чистый `dist/`.
- `npm run typecheck` — `tsc --noEmit` по `src` и `tests`.
- `npm run package` — сборка + `nomada-extension.zip` для Chrome Web Store (zip в git не хранится).
- `npm run build:firefox` / `npm run package:firefox` — версия для Firefox в `dist-firefox/`, `nomada-firefox.zip` и `nomada-firefox-source.zip` (исходники для AMO, `git archive HEAD`).
- `npm run proxy-list` — собрать `proxies.json` локально (`-- --limit 50` для пробы; полный прогон делает GitHub Actions).
- `npm run lint:firefox` / `npm run start:firefox` — `web-ext lint` / запуск Firefox с расширением.
- `npm run dev:popup` — Запуск сборки попапа в режиме watch (удобно для стилизации).
- `npm run test` — Запуск тестов на Vitest.
