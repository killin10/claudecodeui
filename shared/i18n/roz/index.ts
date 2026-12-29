import en from './en.json' with { type: 'json' };
import zhCN from './zh-CN.json' with { type: 'json' };
import zhTW from './zh-TW.json' with { type: 'json' };
import ja from './ja.json' with { type: 'json' };
import ko from './ko.json' with { type: 'json' };
import fr from './fr.json' with { type: 'json' };
import es from './es.json' with { type: 'json' };
import de from './de.json' with { type: 'json' };
import it from './it.json' with { type: 'json' };
import ptBR from './pt-BR.json' with { type: 'json' };
import ru from './ru.json' with { type: 'json' };
import tr from './tr.json' with { type: 'json' };
import id from './id.json' with { type: 'json' };
import cs from './cs.json' with { type: 'json' };
import he from './he.json' with { type: 'json' };

import sensor from './sensor/en.json' with { type: 'json' };
import sensorCN from './sensor/zh-CN.json' with { type: 'json' };

const bundles = { en, 'zh-CN': zhCN, 'zh-TW': zhTW, ja, ko, fr, es, de, it, 'pt-BR': ptBR, ru, tr, id, cs, he };
/** Shared by the web workspace and owner-scoped Roz notifications. */
export const rozLocales = Object.fromEntries(Object.entries(bundles).map(([locale, labels]) =>
  [locale, { ...labels, ...(locale === 'zh-CN' ? sensorCN : sensor) }])) as Record<keyof typeof bundles, typeof en & typeof sensor>;
export type RozTextKey = keyof typeof rozLocales.en;
