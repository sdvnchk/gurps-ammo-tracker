/**
 * GURPS Ammo Tracker — main.js  v2.0
 * Foundry VTT v13 | GURPS 4e Game Aid
 *
 * Реальная структура данных (проверено):
 *   actor.system.equipment.carried  — объект, где ключи "00000", "00001", ...
 *   Каждый элемент: { name, uuid, parentuuid, count, contains: { ... } }
 *   Иерархия: оружие.contains → магазин.contains → патроны
 *   Связь: child.parentuuid === parent.uuid
 *   Количество: item.count
 *   Обновление: actor.update({ "system.equipment.carried.00000.contains.00000.count": N })
 */

const MODULE_ID   = 'gurps-ammo-tracker';
const MODULE_NAME = 'GURPS Ammo Tracker';

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/* ═══════════════════════════════════════════════════════════
   РАЗДЕЛ 1 — ОБХОД ДЕРЕВА СНАРЯЖЕНИЯ
   ═══════════════════════════════════════════════════════════ */

/**
 * Рекурсивно собрать все узлы дерева equipment в плоский массив.
 * Каждый элемент обогащается полем _path — строкой для actor.update().
 *
 * @param {Object} node      — объект contains (или корневой carried/other)
 * @param {string} basePath  — e.g. "system.equipment.carried"
 * @returns {{ item: Object, path: string }[]}
 */
function flattenEquipment(node, basePath) {
  const result = [];
  for (const [key, item] of Object.entries(node)) {
    if (typeof item !== 'object' || item === null) continue;
    const itemPath = `${basePath}.${key}`;
    result.push({ item, path: itemPath });
    if (item.contains && typeof item.contains === 'object') {
      result.push(...flattenEquipment(item.contains, `${itemPath}.contains`));
    }
  }
  return result;
}

/**
 * Получить все предметы актёра (carried + other) в плоском виде.
 * @param {Actor} actor
 * @returns {{ item: Object, path: string }[]}
 */
function getAllEquipment(actor) {
  const eq = actor.system?.equipment ?? {};
  const result = [];
  for (const section of ['carried', 'other']) {
    if (eq[section] && typeof eq[section] === 'object') {
      result.push(...flattenEquipment(eq[section], `system.equipment.${section}`));
    }
  }
  return result;
}

/**
 * Получить прямых детей узла по parentuuid.
 * @param {Actor}  actor
 * @param {string} parentUuid
 * @returns {{ item: Object, path: string }[]}
 */
function getChildrenByUuid(actor, parentUuid) {
  return getAllEquipment(actor).filter(({ item }) => item.parentuuid === parentUuid);
}

/**
 * Проверить, является ли предмет патронами.
 * Ориентируемся на имя: Ammo / Round / Патрон / Parabellum / Bullet / Cartridge.
 * @param {Object} item  — raw item из equipment tree (не Item-документ)
 * @returns {boolean}
 */
const AMMO_BASE_PATTERN = /ammo|round|патрон|parabellum|bullet|cartridge/i;

function isAmmo(item) {
  const name = item.name ?? '';
  if (AMMO_BASE_PATTERN.test(name)) return true;

  // Проверяем регистрацию настройки перед вызовом get — избегаем исключения
  if (!game.settings?.settings?.has(`${MODULE_ID}.ammoKeywords`)) return false;

  try {
    const extra = game.settings.get(MODULE_ID, 'ammoKeywords') ?? '';
    if (!extra.trim()) return false;
    const keywords = extra.split(',').map(k => k.trim()).filter(Boolean);
    return keywords.some(k => name.toLowerCase().includes(k.toLowerCase()));
  } catch (err) {
    console.warn(`[${MODULE_ID}] isAmmo: ошибка чтения настройки ammoKeywords:`, err);
    return false;
  }
}

/* ═══════════════════════════════════════════════════════════
   РАЗДЕЛ 2 — ДИАЛОГИ
   ═══════════════════════════════════════════════════════════ */

/**
 * Диалог 1: сколько выстрелов?
 * @param {string} weaponName
 * @returns {Promise<number|null>}
 */
async function askShotCount(weaponName) {
  return new Promise((resolve) => {
    new Dialog({
      title: `${MODULE_NAME} — Выстрел`,
      content: `
        <form autocomplete="off">
          <p style="margin-bottom:8px;">
            Оружие: <strong>${escapeHtml(weaponName)}</strong>
          </p>
          <div class="form-group">
            <label for="ammo-shots">Сколько выстрелов сделать?</label>
            <input
              type="number" id="ammo-shots" name="ammo-shots"
              value="1" min="1" step="1"
              style="width:80px;text-align:center;"
            />
          </div>
        </form>`,
      buttons: {
        shoot: {
          icon:  '<i class="fas fa-crosshairs"></i>',
          label: 'Стрелять',
          callback: (html) => {
            const el = html instanceof HTMLElement
              ? html.querySelector('#ammo-shots')
              : html.find('#ammo-shots')[0];
            const v = parseInt(el?.value ?? '1', 10);
            resolve(isNaN(v) || v < 1 ? 1 : v);
          }
        },
        cancel: {
          icon:  '<i class="fas fa-times"></i>',
          label: 'Отмена',
          callback: () => resolve(null)
        }
      },
      default: 'shoot',
      close: () => resolve(null)
    }).render(true);
  });
}

/**
 * Диалог перезарядки: сколько патронов зарядить?
 * @param {string} weaponName
 * @param {string} ammoName
 * @param {number} currentAmmo
 * @param {number} available   — суммарное количество свободных патронов
 * @returns {Promise<number|null>}
 */
async function askReloadCount(weaponName, ammoName, currentAmmo, available, capacity, spaceInMag) {
  const maxLoad = spaceInMag; // уже учитывает и вместимость, и наличие патронов
  const capacityLine = capacity !== null
    ? `<tr>
         <td style="padding:2px 8px;color:#666;">Вместимость:</td>
         <td style="padding:2px 8px;"><strong>${capacity}</strong> патр.</td>
       </tr>
       <tr>
         <td style="padding:2px 8px;color:#666;">Свободно мест:</td>
         <td style="padding:2px 8px;"><strong>${spaceInMag}</strong></td>
       </tr>`
    : '';

  return new Promise((resolve) => {
    new Dialog({
      title: `${MODULE_NAME} — Перезарядка`,
      content: `
        <form autocomplete="off">
          <p style="margin-bottom:6px;">
            Оружие: <strong>${escapeHtml(weaponName)}</strong>
          </p>
          <table style="width:100%;border-collapse:collapse;margin-bottom:10px;">
            <tr>
              <td style="padding:2px 8px;color:#666;">В магазине:</td>
              <td style="padding:2px 8px;"><strong>${currentAmmo}</strong> патр.</td>
            </tr>
            ${capacityLine}
            <tr>
              <td style="padding:2px 8px;color:#666;">Доступно в инвентаре:</td>
              <td style="padding:2px 8px;"><strong>${available}</strong> патр. (${escapeHtml(ammoName)})</td>
            </tr>
          </table>
          <div class="form-group">
            <label for="reload-count">Сколько патронов зарядить?</label>
            <input
              type="number" id="reload-count" name="reload-count"
              value="${maxLoad}" min="1" max="${maxLoad}" step="1"
              style="width:80px;text-align:center;"
            />
          </div>
        </form>`,
      buttons: {
        reload: {
          icon:  '<i class="fas fa-rotate-right"></i>',
          label: 'Зарядить',
          callback: (html) => {
            const el = html instanceof HTMLElement
              ? html.querySelector('#reload-count')
              : html.find('#reload-count')[0];
            const v = parseInt(el?.value ?? '1', 10);
            resolve(isNaN(v) || v < 1 ? 1 : Math.min(v, maxLoad));
          }
        },
        cancel: {
          icon:  '<i class="fas fa-times"></i>',
          label: 'Отмена',
          callback: () => resolve(null)
        }
      },
      default: 'reload',
      close: () => resolve(null)
    }).render(true);
  });
}

/**
 * Диалог 2: подтверждение списания.
 * @param {number} shots
 * @param {string} magazineName
 * @param {number} currentAmmo
 * @returns {Promise<boolean>}
 */
async function confirmDeduction(shots, magazineName, currentAmmo) {
  const remaining = currentAmmo - shots;
  const warn = remaining === 0
    ? `<p style="color:#c0392b;font-weight:bold;margin-top:8px;">⚠️ Магазин будет опустошён!</p>`
    : remaining <= 3
      ? `<p style="color:#e67e22;font-weight:bold;margin-top:8px;">⚠️ Останется всего ${remaining} патр.!</p>`
      : '';

  return new Promise((resolve) => {
    new Dialog({
      title: `${MODULE_NAME} — Подтверждение`,
      content: `
        <p>
          Списать <strong>${shots}</strong> патр. из
          <strong>${escapeHtml(magazineName)}</strong>?
        </p>
        <table style="width:100%;border-collapse:collapse;margin-top:6px;">
          <tr>
            <td style="padding:2px 8px;color:#666;">Текущий остаток:</td>
            <td style="padding:2px 8px;"><strong>${currentAmmo}</strong></td>
          </tr>
          <tr>
            <td style="padding:2px 8px;color:#666;">Станет:</td>
            <td style="padding:2px 8px;"><strong>${remaining}</strong></td>
          </tr>
        </table>
        ${warn}`,
      buttons: {
        confirm: {
          icon:  '<i class="fas fa-check"></i>',
          label: 'Подтвердить',
          callback: () => resolve(true)
        },
        cancel: {
          icon:  '<i class="fas fa-times"></i>',
          label: 'Отмена',
          callback: () => resolve(false)
        }
      },
      default: 'confirm',
      close: () => resolve(false)
    }).render(true);
  });
}

/* ═══════════════════════════════════════════════════════════
   РАЗДЕЛ 3 — ЧАТ-СООБЩЕНИЕ
   ═══════════════════════════════════════════════════════════ */

async function postAmmoMessage(actor, weaponName, magazineName, shotsUsed, remaining, rangedAttack = null) {
  const badge = remaining === 0
    ? `<div style="background:#c0392b;color:#fff;border-radius:3px;
                   padding:3px 8px;margin-top:8px;font-weight:bold;">
         ⚠️ МАГАЗИН ПУСТ
       </div>`
    : remaining <= 3
      ? `<div style="background:#e67e22;color:#fff;border-radius:3px;
                     padding:3px 8px;margin-top:8px;font-weight:bold;">
           ⚠️ Мало патронов: ${remaining} шт.
         </div>`
      : '';

  // Кликабельная OTF-ссылка для броска атаки
  // GURPS автоматически превращает [R:"..."] в кликабельную ссылку
  const attackLink = (rangedAttack && shotsUsed > 0)
    ? `<div style="margin-top:10px;padding-top:8px;border-top:1px solid #c9a96e;text-align:center;color:#5d3a1a;">
         <span style="font-size:0.9em;">Бросок атаки (${shotsUsed} ${shotsUsed === 1 ? 'выстрел' : shotsUsed < 5 ? 'выстрела' : 'выстрелов'}):</span><br>
         <span style="font-size:1.05em;font-weight:bold;">[R:"${escapeHtml(rangedAttack.name)}"]</span>
       </div>`
    : '';

  const content = `
    <div style="
      border:1px solid #8b4513;border-radius:5px;
      padding:10px 12px;
      background:linear-gradient(135deg,#fdf6e3,#fae8c0);
      font-family:sans-serif;
    ">
      <div style="
        font-size:1.1em;font-weight:bold;color:#5d3a1a;
        border-bottom:1px solid #c9a96e;
        padding-bottom:4px;margin-bottom:8px;
      ">🔫 ${escapeHtml(weaponName)}</div>
      <div style="display:grid;grid-template-columns:auto 1fr;gap:2px 12px;">
        <span style="color:#7f6030;">Магазин:</span>
        <span><strong>${escapeHtml(magazineName)}</strong></span>
        <span style="color:#7f6030;">Потрачено:</span>
        <span><strong>${shotsUsed}</strong> патр.</span>
        <span style="color:#7f6030;">Остаток:</span>
        <span><strong>${remaining}</strong> патр.</span>
      </div>
      ${badge}
      ${attackLink}
    </div>`;

  await ChatMessage.create({
    speaker: ChatMessage.getSpeaker({ actor }),
    content,
  });
}

/* ═══════════════════════════════════════════════════════════
   РАЗДЕЛ 4 — ОСНОВНАЯ ЛОГИКА
   ═══════════════════════════════════════════════════════════ */

/**
 * Главная функция — вызывается при нажатии кнопки на оружии.
 *
 * @param {Actor}  actor
 * @param {Object} weaponItem    — raw item из equipment tree
 * @param {Object} rangedAttack  — данные из system.ranged (опционально, для броска атаки)
 */
async function handleAmmoButtonClick(actor, weaponItem, rangedAttack = null) {

  // ── 0. Только владелец может списывать патроны ───────────
  if (!actor.isOwner) {
    ui.notifications.warn(`${MODULE_NAME}: Нет прав на изменение "${actor.name}".`);
    return;
  }

  // ── 1. Определяем структуру боеприпасов ─────────────────
  const resolved = resolveWeaponAmmo(actor, weaponItem);
  if (!resolved) {
    ui.notifications.warn(
      `${MODULE_NAME}: У "${weaponItem.name}" не найдены боеприпасы. ` +
      `Убедитесь, что патрон вложен в оружие (или в магазин внутри оружия).`
    );
    return;
  }

  const { ammoItem, ammoPath, magazine, isDirect } = resolved;
  // Имя контейнера для отображения: магазин или само оружие (для прямой структуры)
  const containerName = magazine ? magazine.name : weaponItem.name;
  const currentAmmo   = ammoItem.count ?? 0;

  // ── 2. Боеприпасы закончились? ──────────────────────────
  if (currentAmmo <= 0) {
    ui.notifications.error(
      `${MODULE_NAME}: "${isDirect ? weaponItem.name : magazine.name}" — боеприпасы закончились!`
    );
    await postAmmoMessage(actor, weaponItem.name, containerName, 0, 0, rangedAttack);
    return;
  }

  // ── 3. Диалог 1: сколько выстрелов ──────────────────────
  const shots = await askShotCount(weaponItem.name);
  if (shots === null) return;

  // ── 4. Хватает ли боеприпасов? ───────────────────────────
  if (shots > currentAmmo) {
    ui.notifications.error(
      `${MODULE_NAME}: Недостаточно боеприпасов! ` +
      `Требуется: ${shots}, в наличии: ${currentAmmo}.`
    );
    return;
  }

  // ── 5. Диалог 2: подтверждение ───────────────────────────
  const confirmed = await confirmDeduction(shots, containerName, currentAmmo);
  if (!confirmed) return;

  // ── 6. Обновляем count через actor.update ────────────────
  const updateKey = `${ammoPath}.count`;
  const newCount  = currentAmmo - shots;

  try {
    await actor.update({ [updateKey]: newCount });
  } catch (err) {
    ui.notifications.error(`${MODULE_NAME}: Ошибка обновления — ${err.message}`);
    console.error(`[${MODULE_ID}]`, err);
    return;
  }

  // ── 7. Сообщение в чат ───────────────────────────────────
  await postAmmoMessage(actor, weaponItem.name, containerName, shots, newCount, rangedAttack);
  ui.notifications.info(
    `${MODULE_NAME}: Списано ${shots}. Остаток: ${newCount}.`
  );

  // ── 9. Обновляем счётчик на кнопке (если она видна) ─────
  updateAmmoCounters(actor);
}

/**
 * Перезарядка: перенос свободных патронов из инвентаря в магазин оружия.
 * @param {Actor}  actor
 * @param {Object} weaponItem
 */
async function handleReloadButtonClick(actor, weaponItem) {
  if (!actor.isOwner) {
    ui.notifications.warn(`${MODULE_NAME}: Нет прав на изменение "${actor.name}".`);
    return;
  }

  // Определяем структуру боеприпасов (магазин или прямые)
  const resolved = resolveWeaponAmmo(actor, weaponItem);
  if (!resolved) {
    ui.notifications.warn(`${MODULE_NAME}: У "${weaponItem.name}" не найдены боеприпасы.`);
    return;
  }

  const { ammoItem, ammoPath, magazine, capacity } = resolved;
  const containerName = magazine ? magazine.name : weaponItem.name;
  const currentAmmo   = ammoItem.count ?? 0;

  // Проверяем — контейнер уже полный?
  if (capacity !== null && currentAmmo >= capacity) {
    ui.notifications.info(
      `${MODULE_NAME}: "${containerName}" уже полный (${currentAmmo}/${capacity}).`
    );
    return;
  }

  // Свободные патроны — такие же по имени, но не внутри этого оружия
  const allEq = getAllEquipment(actor);
  const looseAmmo = allEq.filter(({ item, path }) =>
    isAmmo(item)
    && item.uuid !== ammoItem.uuid
    && item.name === ammoItem.name
    && (item.count ?? 0) > 0
    && path.startsWith('system.equipment.carried')
  );

  if (!looseAmmo.length) {
    ui.notifications.warn(
      `${MODULE_NAME}: Нет свободных патронов "${ammoItem.name}" для перезарядки.`
    );
    return;
  }

  const available = looseAmmo.reduce((sum, { item }) => sum + (item.count ?? 0), 0);
  // Максимум для зарядки: либо по вместимости магазина, либо по наличию патронов
  const spaceInMag = capacity !== null ? capacity - currentAmmo : available;
  const maxLoad    = Math.min(available, spaceInMag);

  const toLoad = await askReloadCount(weaponItem.name, ammoItem.name, currentAmmo, available, capacity, maxLoad);
  if (toLoad === null) return;

  // Списываем патроны из свободных стопок по одной
  const updates = {};
  let need = toLoad;
  for (const { item: la, path: laPath } of looseAmmo) {
    if (need <= 0) break;
    const take = Math.min(need, la.count ?? 0);
    updates[`${laPath}.count`] = (la.count ?? 0) - take;
    need -= take;
  }
  updates[`${ammoPath}.count`] = currentAmmo + toLoad;

  try {
    await actor.update(updates);
  } catch (err) {
    ui.notifications.error(`${MODULE_NAME}: Ошибка перезарядки — ${err.message}`);
    console.error(`[${MODULE_ID}]`, err);
    return;
  }

  ui.notifications.info(
    `${MODULE_NAME}: Заряжено ${toLoad} патр. В магазине: ${currentAmmo + toLoad}.`
  );
  updateAmmoCounters(actor);
}

/**
 * Обновить все счётчики патронов на активном листе актёра.
 * Вызывается после списания боеприпасов.
 * @param {Actor} actor
 */
function updateAmmoCounters(actor) {
  // Ищем все счётчики на открытых листах этого актёра
  const sheets = Object.values(ui.windows).filter(
    w => w.actor?.id === actor.id
  );

  const allEq = getAllEquipment(actor); // кэшируем один раз для всех листов

  for (const sheet of sheets) {
    const rootEl = sheet.element?.[0] ?? sheet.element;
    if (!rootEl) continue;

    const counters = rootEl.querySelectorAll('.gurps-ammo-counter');
    for (const counter of counters) {
      // Берём uuid оружия прямо из кнопки — работает для всех типов листов
      const btn = counter.closest('.gurps-ammo-control')?.querySelector('.gurps-ammo-btn');
      if (!btn) continue;

      const weaponUuid = btn.dataset.weaponUuid;
      let rawItem;

      if (weaponUuid) {
        rawItem = allEq.find(({ item }) => item.uuid === weaponUuid)?.item;
      } else {
        // Запасной путь: поиск по data-uuid / data-key строки
        const row  = counter.closest('[data-uuid], [data-key]');
        const uuid = row?.dataset.uuid;
        const key  = row?.dataset.key;
        if (uuid) rawItem = allEq.find(({ item }) => item.uuid === uuid)?.item;
        else if (key) rawItem = allEq.find(({ path }) => path.endsWith(`.${key}`))?.item;
      }

      if (!rawItem) continue;

      // Пересчитываем количество и вместимость
      const { count: newCount, capacity: newCap } = getMagazineAmmoInfo(actor, rawItem);
      counter.textContent = newCap !== null ? `${newCount}/${newCap}` : `${newCount}`;
      counter.style.color = newCount === 0 ? '#c0392b' : newCount <= 3 ? '#e67e22' : '#27ae60';
      counter.setAttribute('title', newCap !== null
        ? `Патронов в магазине: ${newCount} / ${newCap}`
        : `Патронов в магазине: ${newCount}`);
    }
  }
}

/* ═══════════════════════════════════════════════════════════
   РАЗДЕЛ 5 — ИНЪЕКЦИЯ КНОПОК В ЛИСТ АКТЁРА
   ═══════════════════════════════════════════════════════════ */

/**
 * Найти raw-item из дерева equipment по uuid.
 * @param {Actor}  actor
 * @param {string} uuid
 * @returns {{ item: Object, path: string }|undefined}
 */
function findEquipmentByUuid(actor, uuid) {
  return getAllEquipment(actor).find(({ item }) => item.uuid === uuid);
}

/**
 * Определить, есть ли у предмета вложенные предметы.
 * @param {Object} rawItem
 * @returns {boolean}
 */
function hasChildren(rawItem) {
  return rawItem.contains
    && typeof rawItem.contains === 'object'
    && Object.keys(rawItem.contains).length > 0;
}

/**
 * Хук renderActorSheet.
 * Foundry v13: html — HTMLElement (не jQuery). Поддерживаем оба варианта.
 */
Hooks.on('renderActorSheet', (app, html, _data) => {
  try {
    const actor = app.actor ?? app.document;
    if (!actor) return;

    const rootEl = html instanceof HTMLElement ? html : html[0];
    if (!rootEl) return;

    const combatTab   = rootEl.querySelector('.tab[data-tab="combat"]');
    const gcsRanged   = rootEl.querySelector('#ranged.gga-table');

    if (combatTab) {
      injectIntoRangedSection(actor, combatTab);       // Modern Sheet
    } else if (gcsRanged) {
      injectIntoGCSRangedSection(actor, gcsRanged);    // Full (GCS) Sheet
    } else {
      injectByDataUuidFiltered(actor, rootEl);
      injectByDataKeyFiltered(actor, rootEl);
    }
  } catch (err) {
    console.error(`[${MODULE_ID}] renderActorSheet error:`, err);
  }
});

/**
 * Специализированная инъекция для секции RANGED в GURPS Modern Sheet.
 * 
 * Проблема: Ranged атаки хранятся в system.ranged.00000 и НЕ связаны напрямую
 * с equipment через ID. Связываем через совпадение имени оружия.
 * 
 * @param {Actor} actor
 * @param {HTMLElement} combatTab
 */
function injectIntoRangedSection(actor, combatTab) {
  // Найти секцию RANGED по data-section="ranged"
  const rangedSection = combatTab.querySelector('.ms-section[data-section="ranged"]');
  if (!rangedSection) return;

  // Найти все строки атак внутри
  const attackRows = rangedSection.querySelectorAll('.ms-attack-row[data-key*="ranged"]');
  if (!attackRows.length) return;

  const allEquipment = getAllEquipment(actor);

  for (const row of attackRows) {
    const dataKey = row.dataset.key; // "system.ranged.00000"
    if (!dataKey) continue;

    // Извлекаем ключ (00000)
    const rangedKey = dataKey.split('.').pop();
    
    // Получаем данные ranged-атаки из actor.system.ranged
    const rangedAttack = actor.system?.ranged?.[rangedKey];
    if (!rangedAttack) continue;

    // Ищем соответствующее снаряжение по имени
    // rangedAttack.name обычно содержит название оружия, например "Glock 17, 9x19mm"
    const weaponName = rangedAttack.name ?? '';
    
    // Находим equipment с похожим именем (начало совпадает)
    const weaponEq = allEquipment.find(({ item }) => {
      const eqName = item.name ?? '';
      // Проверяем, что имя снаряжения начинается с имени оружия
      // или наоборот (учитываем варианты вроде "Glock 17" vs "Glock 17, 9x19mm")
      return eqName.includes(weaponName.split(',')[0]) || 
             weaponName.includes(eqName.split(',')[0]);
    });

    if (!weaponEq) continue;
    if (!hasChildren(weaponEq.item)) continue;

    // Добавляем кнопку в строку атаки
    addButtonToAttackRow(actor, weaponEq.item, rangedAttack, row);
  }
}

/**
 * Инъекция для Full (GCS) Sheet — секция #ranged.gga-table.
 * Строки: .rangeddraggable[data-key="system.ranged.00000"]
 * Кнопка вставляется в .desc (ячейка с названием оружия).
 *
 * @param {Actor}       actor
 * @param {HTMLElement} rangedSection  — div#ranged.gga-table
 */
function injectIntoGCSRangedSection(actor, rangedSection) {
  const weaponRows = rangedSection.querySelectorAll('.rangeddraggable[data-key^="system.ranged."]');
  if (!weaponRows.length) return;

  const allEquipment = getAllEquipment(actor);

  for (const row of weaponRows) {
    const dataKey = row.dataset.key;           // "system.ranged.00000"
    if (!dataKey) continue;

    const rangedKey    = dataKey.split('.').pop();
    const rangedAttack = actor.system?.ranged?.[rangedKey];
    if (!rangedAttack) continue;

    const weaponName = rangedAttack.name ?? '';
    const weaponEq   = allEquipment.find(({ item }) => {
      const eqName = item.name ?? '';
      return eqName.includes(weaponName.split(',')[0]) ||
             weaponName.includes(eqName.split(',')[0]);
    });

    if (!weaponEq) continue;
    if (!hasChildren(weaponEq.item)) continue;

    addButtonToAttackRow(actor, weaponEq.item, rangedAttack, row);
  }
}

/**
 * Вариант А: строки с атрибутом data-uuid (содержит Foundry UUID предмета).
 * В GURPS листе uuid элемента снаряжения — это собственный uuid из дерева.
 */
function injectByDataUuid(actor, rootEl) {
  // GURPS Game Aid рендерит строки снаряжения примерно так:
  // <li data-uuid="EvwjIyp8ZY8L7N31j" ...>
  // или через data-item-id, data-key и т.д.
  // Пробуем несколько селекторов
  const candidates = [
    ...rootEl.querySelectorAll('[data-uuid]'),
    ...rootEl.querySelectorAll('[data-item-uuid]'),
  ];

  for (const row of candidates) {
    const uuid = row.dataset.uuid ?? row.dataset.itemUuid;
    if (!uuid) continue;

    const found = findEquipmentByUuid(actor, uuid);
    if (!found) continue;

    const { item: rawItem } = found;
    if (!hasChildren(rawItem)) continue;

    addButtonToRow(actor, rawItem, row);
  }
}

/**
 * Вариант Б: строки с атрибутом data-key (числовой индекс "00000", "00001"...).
 * GURPS Game Aid часто использует именно этот подход.
 */
function injectByDataKey(actor, rootEl) {
  const rows = rootEl.querySelectorAll('[data-key]');
  const allEq = getAllEquipment(actor);

  for (const row of rows) {
    const key = row.dataset.key;
    if (!key) continue;

    // Ищем элемент, чей path заканчивается на этот ключ
    const found = allEq.find(({ path }) => path.endsWith(`.${key}`));
    if (!found) continue;

    const { item: rawItem } = found;
    if (!hasChildren(rawItem)) continue;

    addButtonToRow(actor, rawItem, row);
  }
}

/**
 * Отфильтрованные версии — исключаем строки энкамбранса
 */
function isEncumbranceRow(row) {
  return row.classList.contains('encumbrance-row')
    || row.classList.contains('encumbrance')
    || row.closest('.encumbrance')
    || row.closest('.encumbrance-table')
    || row.dataset.level !== undefined  // encumbrance levels имеют data-level
    || row.querySelector('.enc-level');  // или класс внутри
}

function injectByDataUuidFiltered(actor, rootEl) {
  const candidates = [
    ...rootEl.querySelectorAll('[data-uuid]'),
    ...rootEl.querySelectorAll('[data-item-uuid]'),
  ];

  for (const row of candidates) {
    if (isEncumbranceRow(row)) continue;  // ПРОПУСКАЕМ ЭНКАМБРАНС

    const uuid = row.dataset.uuid ?? row.dataset.itemUuid;
    if (!uuid) continue;

    const found = findEquipmentByUuid(actor, uuid);
    if (!found) continue;

    const { item: rawItem } = found;
    if (!hasChildren(rawItem)) continue;

    addButtonToRow(actor, rawItem, row);
  }
}

function injectByDataKeyFiltered(actor, rootEl) {
  const rows = rootEl.querySelectorAll('[data-key]');
  const allEq = getAllEquipment(actor);

  for (const row of rows) {
    if (isEncumbranceRow(row)) continue;  // ПРОПУСКАЕМ ЭНКАМБРАНС

    const key = row.dataset.key;
    if (!key) continue;

    const found = allEq.find(({ path }) => path.endsWith(`.${key}`));
    if (!found) continue;

    const { item: rawItem } = found;
    if (!hasChildren(rawItem)) continue;

    addButtonToRow(actor, rawItem, row);
  }
}

/**
 * Извлечь вместимость магазина из названия по паттерну "40-round".
 * @param {Object} magazine
 * @returns {number|null}
 */
function getMagazineCapacity(magazine) {
  const match = (magazine.name ?? '').match(/(\d+)[- ]?(?:round|rnd)/i);
  return match ? parseInt(match[1], 10) : null;
}

/**
 * Определить структуру боеприпасов оружия.
 * Поддерживает два варианта:
 *   Стандартный:  Оружие → Магазин → Патроны  (пистолет, автомат)
 *   Прямой:       Оружие → Патроны             (ракетница, гранатомёт)
 *
 * Магазин определяется не по названию, а структурно: дочерний элемент,
 * у которого есть вложенные патроны — это и есть магазин.
 *
 * @param {Actor}  actor
 * @param {Object} weaponItem
 * @returns {{
 *   ammoItem: Object,
 *   ammoPath: string,
 *   magazine: Object|null,   // null для прямой структуры
 *   capacity: number|null,   // null если не определяется
 *   isDirect: boolean
 * }|null}
 */
function resolveWeaponAmmo(actor, weaponItem) {
  const allEq = getAllEquipment(actor);

  // Прямые дети оружия
  const children = allEq.filter(({ item }) => item.parentuuid === weaponItem.uuid);
  if (!children.length) return null;

  // Ищем ребёнка, у которого есть вложенные патроны — это магазин
  for (const { item: child } of children) {
    const ammoGrandchildren = allEq.filter(
      ({ item }) => item.parentuuid === child.uuid && isAmmo(item)
    );
    if (ammoGrandchildren.length) {
      return {
        ammoItem: ammoGrandchildren[0].item,
        ammoPath: ammoGrandchildren[0].path,
        magazine: child,
        capacity: getMagazineCapacity(child),
        isDirect: false,
      };
    }
  }

  // Магазина нет — ищем патроны прямо среди детей оружия (ракетница и т.п.)
  const directAmmo = children.find(({ item }) => isAmmo(item));
  if (directAmmo) {
    return {
      ammoItem: directAmmo.item,
      ammoPath: directAmmo.path,
      magazine: null,
      capacity: null,   // вместимость для прямой структуры не определяется
      isDirect: true,
    };
  }

  return null;
}

/**
 * Получить количество и вместимость боеприпасов оружия.
 * @param {Actor}  actor
 * @param {Object} weaponItem
 * @returns {{ count: number, capacity: number|null }}
 */
function getMagazineAmmoInfo(actor, weaponItem) {
  const resolved = resolveWeaponAmmo(actor, weaponItem);
  if (!resolved) return { count: 0, capacity: null };
  return { count: resolved.ammoItem.count ?? 0, capacity: resolved.capacity };
}

function getTotalAmmoCount(actor, weaponItem) {
  return getMagazineAmmoInfo(actor, weaponItem).count;
}

/**
 * Добавить кнопку в произвольную строку снаряжения (запасные пути инъекции).
 * @param {Actor}       actor
 * @param {Object}      rawItem  - raw equipment item (оружие)
 * @param {HTMLElement} row
 */
function addButtonToRow(actor, rawItem, row) {
  addButtonToAttackRow(actor, rawItem, null, row);
}

/**
 * Добавить кнопку в строку атаки (ranged attack row).
 * Отличается от addButtonToRow тем, что кнопка идёт в .ms-row-actions
 * и сохраняет ссылку на rangedAttack для броска атаки.
 * 
 * @param {Actor}       actor
 * @param {Object}      weaponEquipment  - raw equipment item (оружие из equipment tree)
 * @param {Object}      rangedAttack     - данные из system.ranged.00000
 * @param {HTMLElement} row              - строка .ms-attack-row
 */
function addButtonToAttackRow(actor, weaponEquipment, rangedAttack, row) {
  if (row.querySelector('.gurps-ammo-btn')) return; // уже добавлена

  // Создаём контейнер для кнопки + счётчика
  const container = document.createElement('span');
  container.classList.add('gurps-ammo-control');
  container.style.cssText = 'display:inline-flex;align-items:center;gap:4px;margin-left:6px;';

  // Кнопка выстрела
  const btn = document.createElement('a');
  btn.classList.add('gurps-ammo-btn', 'item-control');
  btn.setAttribute('title',      'Списать патроны');
  btn.setAttribute('aria-label', 'Списать патроны');
  btn.innerHTML = '<i class="fas fa-gun"></i>';
  btn.style.cssText = 'color:#555;cursor:pointer;padding:2px 4px;';

  btn.dataset.weaponUuid = weaponEquipment.uuid;
  if (rangedAttack) btn.dataset.attackName = rangedAttack.name;

  btn.addEventListener('click', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    await handleAmmoButtonClick(actor, weaponEquipment, rangedAttack);
  });

  // Счётчик патронов
  let ammoCount = 0;
  let ammoCap   = null;
  try {
    ({ count: ammoCount, capacity: ammoCap } = getMagazineAmmoInfo(actor, weaponEquipment));
  } catch (err) {
    console.error(`[${MODULE_ID}] getMagazineAmmoInfo error:`, err);
  }
  const counterText = ammoCap !== null ? `${ammoCount}/${ammoCap}` : `${ammoCount}`;
  const counter = document.createElement('span');
  counter.classList.add('gurps-ammo-counter');
  counter.textContent = counterText;
  counter.style.cssText = `
    font-size:0.85em;
    font-weight:bold;
    color:${ammoCount === 0 ? '#c0392b' : ammoCount <= 3 ? '#e67e22' : '#27ae60'};
    min-width:18px;
    text-align:center;
  `;
  counter.setAttribute('title', ammoCap !== null
    ? `Патронов в магазине: ${ammoCount} / ${ammoCap}`
    : `Патронов в магазине: ${ammoCount}`);

  // Кнопка перезарядки
  const reloadBtn = document.createElement('a');
  reloadBtn.classList.add('gurps-reload-btn', 'item-control');
  reloadBtn.setAttribute('title',      'Перезарядить');
  reloadBtn.setAttribute('aria-label', 'Перезарядить');
  reloadBtn.innerHTML = '<i class="fas fa-rotate-right"></i>';
  reloadBtn.style.cssText = 'color:#555;cursor:pointer;padding:2px 4px;';

  reloadBtn.addEventListener('click', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    await handleReloadButtonClick(actor, weaponEquipment);
  });

  container.appendChild(btn);
  container.appendChild(counter);
  container.appendChild(reloadBtn);

  // Вставляем в ячейку с названием оружия
  // Порядок приоритета: Modern Sheet → GCS Sheet → прочие варианты
  const nameCol = row.querySelector('.ms-attack-name')   // Modern Sheet
               ?? row.querySelector('.desc');             // Full (GCS) Sheet
  if (nameCol) {
    nameCol.appendChild(container);
  } else {
    const usageCol = row.querySelector('.ms-attack-usage');
    if (usageCol) {
      usageCol.prepend(container);
    } else {
      const actionsCol = row.querySelector('.ms-row-actions');
      if (actionsCol) {
        actionsCol.prepend(container);
      } else {
        row.appendChild(container);
      }
    }
  }
}

/* ═══════════════════════════════════════════════════════════
   РАЗДЕЛ 6 — ИНИЦИАЛИЗАЦИЯ И ОТЛАДКА
   ═══════════════════════════════════════════════════════════ */

Hooks.once('init', () => {
  console.log(`[${MODULE_ID}] Initializing ${MODULE_NAME}...`);

  game.settings.register(MODULE_ID, 'ammoKeywords', {
    name:  'Дополнительные ключевые слова патронов',
    hint:  'Через запятую. Пример: Royal Ordnance, Shot, Снаряд. Регистр не важен.',
    scope:  'world',
    config: true,
    type:   String,
    default: '',
  });
});

Hooks.once('ready', () => {
  console.log(`[${MODULE_ID}] ${MODULE_NAME} ready.`);

  // Экспонируем функции отладки глобально
  window.GurpsAmmoTracker = {
    getAllEquipment,
    getChildrenByUuid,
    getTotalAmmoCount,
    findEquipmentByUuid,
    handleAmmoButtonClick,
    isAmmo,
    hasChildren
  };
});