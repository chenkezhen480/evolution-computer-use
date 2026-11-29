import { errorText } from './shared/faults.ts';
import type { Image } from './shared/image.ts';
import { defineTool, type ToolResult, type ToolSpec } from './tool.ts';
import { PAGE_KEYS, type Page, type Row } from './browser/page.ts';
import type { Browser } from './browser/browser.ts';
import type { ProcedureLibrary } from './procedures/library.ts';
import { catalogText } from './procedures/catalog.ts';
import { messageRecords, type MessageSink } from './procedures/messages.ts';
import { checkArgs, cut, failureText, fallbackText, finishedText, isPaused, noteRun, pausedText, resultText, runVersions, type Args, type Failure, type Paused, type VersionedRun } from './procedures/run.ts';
import { desktopAdvice, isWebAddress, retryAdvice, WEB_ONLY, type MessageMap, type Procedure } from './procedures/format.ts';
import { DESKTOP_KEYS, type Desktop, type DesktopInput, type DesktopResult } from './desktop/desktop.ts';
import type { PausedRun, RunControl } from './procedures/gates.ts';
import { newRunId, type RunEventDetail, type RunEventName, type RunLog } from './procedures/runlog.ts';

const DESKTOP_NOTE = `操作用户的电脑（后台模式）：看当前窗口的截图，按图上的像素操作；输入直接投给那个窗口，不动用户的鼠标、不抢焦点，用户用着电脑也能用。学会的操作先用 computer_use 找。以管理员权限运行的程序（很多游戏）后台够不着，要用就请用户切到前台模式。action 取一种：open（app 写程序名，打开它当作当前窗口，托盘里的会点开；不写就列出开着的窗口）｜shot（再截一张）｜click（x、y 是截图上的像素；double 双击，right 右键，hold 按住几秒是长按）｜drag（从 x、y 按住拖到 x2、y2 松开；hold 先按住几秒再拖，right 用右键）｜type（text；给 x、y 就先点那里；submit 再回车）｜press（key：${DESKTOP_KEYS}；hold 按住几秒）｜scroll（direction 为 up/down/left/right，可加 x、y）｜zoom（截图上 x、y 到 x2、y2 放大看）｜record（看视频这类会动的：先让它播起来，录 seconds 秒，最多 600；every 每几秒一帧，默认 1；pause 为 false 时录完不暂停）｜stop（停下正在录的）｜review（看录好的：不带参数看全片，from、to 细看一段，at 看某一秒）｜snapshot（只读：把窗口里的按钮、输入框、文字和它们在截图上的位置列成带 #编号的文字，截不清字的时候用；target 选窗口，不给就是当前窗口；budget 最多几条，默认 500）。click、drag、type、press、scroll 也可以不给 x、y，给 ref:"#编号"（可加 snapshot:"s3"、target）作用于 snapshot 列出的那个元素：先走 UIA Pattern（无输入），再投给窗口；元素没了报 STALE_REF，重新 snapshot。也可以给 anchor:{role,name,automationId,nth}（照 snapshot 列的写）代替编号：做这一步时先重新 snapshot 找到它再点，找不到报 NO_MATCH。截图默认缩到 1080p 以内（原图尺寸写在结果里；snapshot、ocr、grid 给的坐标都是截图上的像素，直接用）；shot 可加 fullRes 看原图、grid 画网格量位置、ocr 认出图上的文字。每步之后都有新截图，自己看做对了没有；没反应就换个办法，别重复同一下。`;
/** Foreground mode: the same actions over the whole screen with the real mouse and keyboard. */
const SCREEN_NOTE = `操作用户的电脑（前台模式）：用户把电脑交给了你。看整个屏幕的截图，用真的鼠标键盘按图上的像素操作，游戏和管理员程序也能用；用户的鼠标会跟着动。用户连按两下 Esc 或点屏幕顶上的「停下」就停。action 和后台模式一样：open（把程序放到最前面，没开的会启动；不写 app 就列出窗口）｜shot｜click（x、y，double、right，hold 长按几秒）｜drag（x、y 拖到 x2、y2；hold 先按住几秒，right）｜type（text，可先给 x、y，submit）｜press（key：${DESKTOP_KEYS}；hold 按住几秒，比如游戏里按住 w 走路）｜scroll（direction，可加 x、y）｜zoom（x、y 到 x2、y2）｜record（seconds、every、pause）｜stop｜review（from、to 或 at）｜snapshot（只读：把某个窗口的界面元素和位置列成带 #编号的文字；target 选窗口，不给就是最前面的）。click、drag、type、press、scroll 也可以给 ref:"#编号"（可加 snapshot、target）代替 x、y：先走 UIA Pattern（无输入），不行再用真的鼠标点它现在的位置；元素没了报 STALE_REF。type 不给 x、y、press 不给 ref 时是往前台窗口输入；前台是 DeepSeek Harness 自己的窗口就拒绝（insist:true 可越过）。也可以给 anchor:{role,name,automationId,nth}（照 snapshot 列的写）代替编号：做这一步时先重新 snapshot 找到它再点，找不到报 NO_MATCH。截图默认缩到 1080p 以内（原图尺寸写在结果里；snapshot、ocr、grid 给的坐标都是截图上的像素，直接用）；shot 可加 fullRes 看原图、grid 画网格量位置、ocr 认出图上的文字。走通的步骤可以 procedure_save 存成 where:"screen" 的操作，以后在前台模式下用 procedure_run 回放。`;
/** Both modes: the user may take the computer back between the agent's steps. */
const TAKEOVER_NOTE = `用户接管：每一步输入之前都会看一眼，上一步之后用户有没有动过鼠标或键盘；动过这一步就不做，返回「用户接管了：检测到 01:23 后有鼠标/键盘输入，这一步没做」，这时先问用户，别硬来；连着 3 步被接管，就会像按下「停下」一样暂停，直到用户解除。用户只动了一下、之后不再动，下一步照常。确认过用户的意思、要照样做时，给 insist:true，这一步会做，结果开头写「⚠ 已忽略接管」。`;

export const FORMAT_NOTE = '格式不对时保存会被拒绝并说明哪里不对。文件是 JSON：name（操作名，中文也行，不含 / 和 .）、category（分类，比如 wechat、bilibili）、description、params（{名字:{type,required?}}）、steps。步骤各取一种：open｜click｜type {into,text}｜press｜wait {text|anchor|url,seconds?}｜check｜extract {list,fields,limit?}｜script（可 return，as 存成值；脚本里用参数写 args.参数名，{{参数}} 只在 open、click、type、wait 这些文字里代入）。锚点 {role?,name?,text?,css?,nth?（从 0 数）}，role、name 用 page_read 里看到的；extract 的字段可以只写 attr，读列表项自己。文字里的 {{参数}} 会代入。会向外发出的步骤标 outward:true。extract 一条都没有、某个字段每条都空、带 as 的 script 结果为空，都算没跑通；本来就可能为空的（比如没有未读）在那一步加 allowEmpty:true。check 最多等 3 秒。没跑通而且还没有向外的动作时，会依次试最近 2 个旧版本。onAlarm:true 表示例行操作，procedure_routines 时自动跑（不能有必填参数和 outward 步骤）；summary 可用 {{as 名}} 和 {{count}}。messages 把 extract 的字段记成消息：channel、conversationType 写死，accountId、conversationId、messageId、speakerId、content 必填，其余可选，都是 {{字段}} 模板，outgoing 算出 true 表示是你自己发的。\n用户电脑上用 desktop 走通的：后台模式写 where:"desktop"，前台模式写 where:"screen"（只能在前台模式下跑）。步骤各取一种：open（程序名或窗口标题，比如「微信」「朋友圈」）｜click {x,y,double?,right?,hold?}，元素也可以不靠像素：click {ref:"#5",snapshot?} 用前面一步 snapshot 列出的编号，click {anchor:{role,name,automationId,nth}} 照 snapshot 里写的角色、名字找（回放时先重新 snapshot，窗口挪了也不怕；找不到这一步就没跑通）｜drag {x,y,x2,y2,right?,hold?}（x、y 同样可以换成 ref 或 anchor，x2、y2 还是像素）｜type {text,x?,y?}（位置可以换成 ref 或 anchor）｜press（同 desktop 的按键，可加 hold、ref 或 anchor）｜scroll {direction,x?,y?}（位置可以换成 ref 或 anchor）｜snapshot {target?}（只读：列出界面元素，给后面的 ref 用）｜wait {seconds}。x、y 是 desktop 截图上的像素（desktop 是窗口的截图，screen 是整个屏幕的截图），大小变了会按比例跟着变。回放时步与步之间不停，手动做时等过的地方（点完才弹出的窗口）要写 wait。不能用 onAlarm、summary、messages。跑完会给最后一张截图，自己看做成了没有。\n每一步还可以加：retry {times, waitMs}（没跑通再试几次：times 2–5 默认 3，waitMs 0–5000 默认 500；向外的步骤不重试）｜onError（没跑通时怎么办，默认 stop 停下；passInput 把这一步留给你手动做；errorBranch 跳到 branch:"标签" 指的那一步，标签写在目标步骤的 label 上，每个分支一次运行只跳一次）｜waitFor {text|title|idleMs 三选一, timeoutMs 默认 10000, pollMs 默认 300}（做这一步之前先等：页面上的文字、桌面窗口的标题，或固定毫秒）｜confirm:"原因"（人审门：做这一步前停下来等人批准；发到微信、QQ、钉钉、飞书、邮件、支付这类程序的向外步骤不写也会停）。停下时结果里有一行 {"status":"awaiting_approval","runId":…}，再调 procedure_run 带 approve {runId, decision:"once"|"session"|"deny"} 继续。';

export interface ToolsDeps {
  browser: Pick<Browser, 'run'>; library: ProcedureLibrary;
  /** Where what procedures read as messages is filed; without one the rows are only returned. */
  messages?: MessageSink;
  /** Background mode: one window, posted input. */
  desktop?: Pick<Desktop, 'act'>;
  /** Foreground mode is on: the desktop tool works the whole screen through these instead; saved operations still replay through `desktop`. */
  screen?: Pick<Desktop, 'act'>;
  /** The routine: every `onAlarm` procedure once, a line each. */
  routines(): Promise<string | undefined>;
  /** What the inbox gathered since it was last read; absent when the inbox is off. */
  inbox?(): string | undefined;
  /** What is broken right now, said when the agent asks what it can use. */
  health(): string[];
  /** Where each run is written down, one event a line; without one nothing is written. */
  runs?: RunLog;
  /** Holds the runs paused at a gate until the agent brings a person's answer; without one no step pauses for approval. */
  control?: RunControl;
}

/**
 * The page tools and the catalog: what the agent learns is found with `computer_use` and run with `procedure_run`, so
 * the tool list stays the same however much it learns. Only the user's switches (desktop, inbox) change the list.
 */
export function computerTools(deps: ToolsDeps): ToolSpec[] {
  const run = <T>(work: (page: Page, signal: AbortSignal) => Promise<T>) => deps.browser.run(work);
  // Checked before anything is queued, so a bad argument never launches or waits on the browser.
  const whole = (value: unknown, message: string) => { if (!Number.isSafeInteger(value) || (value as number) < 1) throw new Error(message); return value as number; };
  const REF = 'ref 是 page_read 里方括号中的编号';
  const ref = (value: unknown) => ({ ref: whole(value, REF) });
  const where = (page: Page) => page.brief().then(text => text.split('\n')[0]);
  const page: ToolSpec[] = [
    defineTool({ name: 'page_open', description: '在专用浏览器里打开一个地址（浏览器没开会先打开它，窗口在桌面上，不用用户的鼠标键盘），返回页面上的元素和文字，同 page_read。要登录时请用户在那个窗口里扫码或输入，登录态会留下。', parameters: { url: { type: 'string', required: true } },
      execute: async ({ url }) => { if (!isWebAddress(url)) throw new Error(WEB_ONLY); return run(async p => { await p.open(url); return p.read(); }); } }),
    defineTool({ name: 'page_read', description: '读当前页面：每个可操作元素一行，[编号] 角色 名称；编号在页面不跳转时一直有效。page 翻看更多元素，ref 只看某个元素里面。之后附可见文字（截断）。', parameters: { page: { type: 'integer' }, ref: { type: 'integer' } },
      execute: async ({ page: index, ref: scope }) => {
        const options = { ...(index === undefined ? {} : { page: whole(index, 'page 应该是 1 以上的整数') }), ...(scope === undefined ? {} : ref(scope)) };
        return run(p => p.read(options));
      } }),
    defineTool({ name: 'page_click', description: '点 page_read 给出的编号。', parameters: { ref: { type: 'integer', required: true } },
      execute: async args => { const target = ref(args.ref); return run(async p => { await p.click(target); return `已点击 [${args.ref}]，现在：${await where(p)}`; }); } }),
    defineTool({ name: 'page_type', description: '在编号对应的输入框里输入文字（整段输入，中文也行），框里原有的内容会被替换；submit 为 true 时再按回车。', parameters: { ref: { type: 'integer', required: true }, text: { type: 'string', required: true }, submit: { type: 'boolean' } },
      execute: async args => { const target = ref(args.ref); return run(async p => { await p.type(target, args.text); if (args.submit) await p.press('Enter'); return `已输入，现在：${await where(p)}`; }); } }),
    defineTool({ name: 'page_press', description: `按一个键：${PAGE_KEYS.join('、')}。`, parameters: { key: { type: 'string', required: true } },
      execute: async ({ key }) => run(async p => { await p.press(key); return `已按 ${key}，现在：${await where(p)}`; }) }),
    defineTool({ name: 'page_scroll', description: '滚动一屏左右：direction 为 up 或 down；给 ref 就在那个元素上滚。', parameters: { direction: { type: 'string', required: true }, ref: { type: 'integer' } },
      execute: async args => {
        if (args.direction !== 'up' && args.direction !== 'down') throw new Error('direction 只能是 up 或 down');
        const direction = args.direction, target = args.ref === undefined ? undefined : ref(args.ref);
        return run(async p => { await p.scroll(direction, target); return '已滚动。'; });
      } }),
    defineTool({ name: 'page_wait', description: '等某段文字出现（text，最多等 seconds 秒，默认 10）；或检查某个编号的元素还在（ref，立即返回）。seconds 最多 60。', parameters: { text: { type: 'string' }, ref: { type: 'integer' }, seconds: { type: 'number' } },
      execute: async ({ text, ref: id, seconds = 10 }) => {
        if (text === undefined && id === undefined) throw new Error('要给 text 或 ref');
        if (text !== undefined && !text.trim()) throw new Error('text 不能是空的');
        const target = id === undefined ? undefined : whole(id, REF);
        if (seconds <= 0 || seconds > 60) throw new Error('seconds 应该在 0 到 60 之间');
        return run(async (p, signal) => {
          if (target !== undefined) { await p.read({ ref: target }); return `[${target}] 还在。`; }
          await p.wait({ text: text! }, seconds * 1000, signal); return `等到了「${text}」。`;
        });
      } }),
    defineTool({ name: 'page_shot', description: '截当前页面一张图；只在读文字看不明白时用，图片很占地方。', parameters: {},
      execute: async () => ({ text: '这是专用浏览器当前页面的截图。', images: [{ data: await run(p => p.shot()), mediaType: 'image/png' }] }) }),
    defineTool({ name: 'page_eval', description: '在当前页面里执行一段 JS（可 return 一个能转成 JSON 的值），只在专用浏览器的页面里，碰不到电脑上的文件。十秒超时，结果截到 2000 字。', parameters: { script: { type: 'string', required: true } },
      execute: async ({ script }) => run(async p => cut(JSON.stringify(await p.evaluate(script, {})) ?? 'null', 2000)) }),
  ];
  const procedures: ToolSpec[] = [
    defineTool({ name: 'computer_use', description: '用电脑之前先说这次要用的程序或网站（target 只写对象，比如「微信」「B站」，不写要做的事），返回这一类的说明、学会的操作名和文件所在的文件夹；要看某个操作的参数和步骤就读它的文件。不说就列出现在能用的模块、学会的操作有哪些分类，以及哪里坏了。', parameters: { target: { type: 'string' } },
      // Asked without naming anything, the agent is first told which modules it has right now, and what is broken.
      execute: async ({ target }) => target?.trim() ? catalogText(deps.library, target) : [modules(), catalogText(deps.library), health()].filter(Boolean).join('\n') }),
    defineTool({ name: 'procedure_run', description: '跑一个学会的操作：path 写「分类/操作」，args 是它声明的参数。不调模型，直接回放；没跑通会说第几步、为什么。停在要人批准的步骤前时，带上 approve {runId, decision: "once" 批准这一次 | "session" 这次会话都批准 | "deny" 不做, reason?} 再调一次同样的 path。', parameters: { path: { type: 'string', required: true }, args: { type: 'object' }, approve: { type: 'object' } },
      execute: async ({ path, args, approve }, context) => approve === undefined ? runStored(path, args ?? {}, context.signal) : answered(path, approve as Record<string, unknown>, args ?? {}, context.signal) }),
    // The format is long and only needed when the agent writes one, so it is handed over on asking rather than sent with every step.
    defineTool({ name: 'procedure_save', description: `把用 page_* 或 desktop 走通的步骤存成一个操作，以后用 procedure_run 直接跑；同名覆盖、留下旧版本。文件在 ${deps.library.dir}，也可以直接改。json 是整份操作；第一次写或记不清格式，就不带 json 调一次，会给出完整的格式说明。`, parameters: { json: { type: 'string' } },
      execute: async ({ json }) => {
        if (!json?.trim()) return `操作文件的格式：\n${FORMAT_NOTE}`;
        try {
          const { path, version } = deps.library.save(json);
          const saved = deps.library.get(path)!;
          const advice = [...desktopAdvice(saved), ...retryAdvice(saved)];
          return `已保存 ${path}（第 ${version} 版），可以用 procedure_run 跑了。${advice.length ? `\n先看看这几处：\n${advice.map(line => `- ${line}`).join('\n')}` : ''}`;
        }
        catch (error) { throw new Error(`没有保存：${errorText(error)}（完整格式：不带 json 调一次 procedure_save）`); }
      } }),
    defineTool({ name: 'procedure_note', description: '写某一类操作的说明：这一类对应哪个程序或网站（写上程序名、网址和别称，computer_use 靠它找到这一类）、要注意什么。整份替换，旧的留作版本，最多 1000 字。', parameters: { category: { type: 'string', required: true }, text: { type: 'string', required: true } },
      execute: async ({ category, text }) => {
        try { return `已写好 ${category} 的说明（第 ${deps.library.saveGuide(category, text)} 版）。`; }
        catch (error) { throw new Error(`没有保存：${errorText(error)}`); }
      } }),
    defineTool({ name: 'procedure_routines', description: '把所有标了 onAlarm 的网页操作（例行操作，比如看各处的未读）各跑一次，在单独的标签页里，不动当前页面；每个操作一行结果，没跑通的照实说。', parameters: {},
      execute: async () => (await deps.routines()) ?? '没有例行操作：网页操作里写 "onAlarm": true 就会在这里跑。' }),
  ];
  const live = deps.screen ?? deps.desktop;
  const desktop: ToolSpec[] = !live ? [] : [
    defineTool({ name: 'desktop', description: (deps.screen ? SCREEN_NOTE : DESKTOP_NOTE) + TAKEOVER_NOTE, parameters: {
      action: { type: 'string', required: true }, app: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' }, x2: { type: 'number' }, y2: { type: 'number' },
      double: { type: 'boolean' }, right: { type: 'boolean' }, hold: { type: 'number' }, text: { type: 'string' }, submit: { type: 'boolean' }, key: { type: 'string' }, direction: { type: 'string' },
      seconds: { type: 'number' }, every: { type: 'number' }, from: { type: 'number' }, to: { type: 'number' }, at: { type: 'number' }, pause: { type: 'boolean' },
      target: { type: 'object', description: 'snapshot 选窗口：pid、hwnd、title（标题包含，不分大小写）、exe（进程名）任填几项；都不填就是当前窗口' },
      budget: { type: 'integer', description: 'snapshot 最多列几个元素，默认 500' }, maxNodes: { type: 'integer', description: 'snapshot 最多看多少个节点，默认 10000' }, timeoutMs: { type: 'integer', description: 'snapshot 最多花多少毫秒，默认 1000' },
      insist: { type: 'boolean', description: '输入类步骤用：用户上一步之后动过鼠标键盘也照样做，结果开头会写「⚠ 已忽略接管」' },
      ref: { type: 'string', description: 'click、drag、type、press、scroll 可以不给 x、y，改给 snapshot 列出的 "#编号"：点的是那个元素现在的位置；元素没了报 STALE_REF' },
      snapshot: { type: 'string', description: 'ref 是哪张快照（s3）里的编号；不给就用那个窗口最新的一张' },
      anchor: { type: 'object', description: 'ref 的另一种写法：{role, name, automationId, nth} 里至少写一项（role、name 照 snapshot 列的写，一字不差；nth 从 0 数挑第几个匹配）。做这一步时先重新 snapshot 找到它再点，窗口挪了、列表长了都不怕；找不到报 NO_MATCH' },
      fullRes: { type: 'boolean', description: 'shot 用：不缩到 1080p 以内，按原图像素给（图大、更费 token）' },
      grid: { type: 'boolean', description: 'shot 用：在截图上每 200 像素画一条浅色网格线，左、上每 400 像素标出截图上的坐标，方便量位置（标的就是能直接拿去点的像素）' },
      ocr: { type: 'boolean', description: 'shot 用：把图上的文字认出来（中文优先），结果里按从上到下列成「文字 (x,y)」，坐标是截图上的像素，直接拿去点' },
    }, execute: async (input, context) => {
      context.signal.throwIfAborted();
      return pictured(await live.act(input), deps.screen ? '这是用户电脑整个屏幕的截图。' : '这是用户电脑上当前窗口的截图。');
    } }),
  ];
  const inbox = deps.inbox;
  const mail: ToolSpec[] = !inbox ? [] : [
    defineTool({ name: 'inbox_read', description: '看信箱：任务栏上有程序在闪、或者来了系统通知时，这里汇总一句（每个程序一行）。只告诉你有动静，不替你打开；看不看、回不回你自己定。', parameters: {},
      execute: async () => inbox() ?? '信箱里没有新的动静。' }),
  ];
  return [...page, ...procedures, ...desktop, ...mail];

  /** The modules the agent can use now; the desktop line follows its switch and mode. */
  function modules(): string {
    const desktop = deps.screen ? 'desktop（用户的电脑，前台模式：整个屏幕，真的鼠标键盘）' : deps.desktop ? 'desktop（用户的电脑，后台模式：一个窗口，不动用户的鼠标）' : '';
    return `现在能用：page_*（专用浏览器）、${desktop ? `${desktop}、` : ''}procedure_*（学会的操作）${inbox ? '、inbox_read（信箱）' : ''}。`;
  }
  function health(): string {
    const faults = deps.health();
    return faults.length ? `现在有问题的：\n${faults.map(line => `- ${line}`).join('\n')}` : '';
  }
  function pictured(result: DesktopResult, caption: string): ToolResult {
    if (!result.image) return { text: result.text };
    const image: Image = { ...result.image, caption: result.image.caption ?? caption };
    return { text: result.text, images: [image] };
  }

  /** Filing what was read must never cost the read itself, so a failure is a line after the result. */
  async function filed(path: string, map: MessageMap, rows: Row[], args: Args): Promise<string> {
    if (!deps.messages) return '';
    try {
      const { records, skipped } = messageRecords(path, map, rows, args);
      const { written } = records.length ? await deps.messages.record(records) : { written: 0 };
      return `\n新记进消息记录 ${written} 条${skipped ? `，跳过 ${skipped} 条缺字段的` : ''}。`;
    } catch (error) { return `\n（没能记进消息记录：${errorText(error)}）`; }
  }

  /** A saved operation, newest version first, falling back to the ones it replaced; each run is written down as it happens. */
  async function runStored(path: string, input: Record<string, unknown>, signal: AbortSignal, resume?: { run: PausedRun; decision: 'once' | 'session' }): Promise<ToolResult> {
    const procedure = deps.library.get(path);
    if (!procedure) throw new Error(`没有 ${path} 这个操作，先用 computer_use 看看有哪些`);
    checkArgs(procedure, input);
    const kept = deps.library.kept(path);
    // Each mode replays what was found in it: one window in the background, the whole screen in the foreground.
    const live = procedure.where === 'screen' ? deps.screen : procedure.where === 'desktop' ? deps.desktop : undefined;
    if (procedure.where === 'desktop' && !live) throw new Error(`${path} 是用户电脑上的操作（后台模式），要用户先打开桌面控制`);
    if (procedure.where === 'screen' && !live) throw new Error(`${path} 是在整个屏幕上做的操作（前台模式），要请用户把桌面控制切到前台模式`);
    // A resumed run is the same run: it goes on under its own id, in its own file, from the step it stopped at.
    const resumed = resume?.run, runId = resumed?.runId ?? newRunId(), running = resumed?.procedure ?? procedure;
    const version = resumed?.version ?? deps.library.version(path) ?? 1;
    const events = deps.runs?.bind(runId, path, version);
    const options = {
      gates: deps.control !== undefined,
      ...(resumed ? { resume: { ...resumed.state, approved: true } } : {}),
      ...(deps.control?.isSessionApproved(path) ? { sessionApproved: true } : {}),
      log: (event: RunEventName, detail?: RunEventDetail) => events?.emit(event, detail),
    };
    let outcome: VersionedRun, last: DesktopResult['image'];
    // On the desktop every step answers with a picture; the last one is what the run is checked by.
    const hands = live && { act: async (step: DesktopInput) => { const result = await live.act(step); last = result.image ?? last; return result; } };
    if (!resumed) events?.emit('start'); // a run continued after a pause goes on in its file; `approved` says where it picked up
    try {
      outcome = running.where !== undefined
        ? await runVersions(running, kept, input, hands!, signal, options)
        : await run((p, queued) => runVersions(running, kept, input, p, AbortSignal.any([queued, signal]), options));
    } catch (error) { events?.emit('end', { reason: 'thrown' }); noteRun(deps.library, path, { thrown: error }); throw error; }
    noteRun(deps.library, path, outcome);
    const { result, ran, fallback } = outcome;
    const images: Image[] = last ? [{ ...last, caption: '这是操作跑完时用户电脑上的截图。' }] : [];
    const seen = last ? '\n最后一张截图附在结果里，看看做成了没有。' : '';
    // `retry` on an outward step is kept as written but never used: said once here, so the author can take it off.
    const ignored = running.steps.some(item => 'outward' in item && item.outward === true && item.retry !== undefined) ? '\n（向外的步骤不重试：这个操作里向外的步骤上写的 retry 没起作用，存新版时可以去掉。）' : '';
    if (isPaused(result)) {
      // Nothing of the gated step has run; the run waits here, whole, until the agent brings a person's answer or it expires.
      const waiting: PausedRun = { runId, path, procedure: ran, version, input, state: result.state,
        gate: { step: result.step, index: result.index, action: result.action, ...(result.label === undefined ? {} : { label: result.label }), reason: result.error }, expiresAt: 0 };
      events?.emit('awaiting_approval', { step: result.action, index: result.index, reason: result.error });
      deps.control?.pause(waiting);
      const status = { status: 'awaiting_approval', runId, step: result.step, index: result.index, reason: result.error, scope: 'once' };
      return { text: `${pausedText(result)}\n${JSON.stringify(status)}\n把原因告诉用户，等回答：批准就再调 procedure_run，带同样的 path 和 approve {runId: "${runId}", decision: "once"}（这次会话里这个操作的批准都给用 "session"），不做用 "deny"。十分钟内没有回答，这次运行就过期了。` + seen, images };
    }
    events?.emit('end', { reason: result.ok ? 'ok' : 'handoff' in result ? 'handoff' : 'failed' });
    if (!result.ok) return { text: failureText(path, result) + seen + ignored, images };
    if (running.where !== undefined) return { text: '做完了。' + (result.notes ?? []).map(note => `\n${note}`).join('') + (fallback ? `（${fallbackText(fallback)}趁现在用 desktop 把最新版走通再存。）` : '') + (seen || '（没有截图，用 desktop shot 看看结果）') + ignored, images };
    // The version that ran declares what it read, and its own arguments are what fill the records.
    const messages = ran.messages && result.rows.length ? await filed(path, ran.messages, result.rows, checkArgs(ran, input)) : '';
    return { text: finishedText(ran, result, checkArgs(ran, input)) + messages + (fallback ? `\n（${fallbackText(fallback)}页面可能改了，或新旧页面并存。趁现在修：用 page_* 看看现在的页面，改好再 procedure_save，新旧页面都要能跑。）` : '') + ignored };
  }

  /**
   * The agent brings a person's answer for a run paused at a gate. The run is taken out as it is answered, so an answer
   * counts once; one that came too late finds it expired, and nothing of the gated step has run either way.
   */
  async function answered(path: string, approve: Record<string, unknown>, input: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
    const control = deps.control, { runId, decision, reason } = approve;
    if (!control || typeof runId !== 'string' || (decision !== 'once' && decision !== 'session' && decision !== 'deny') || (reason !== undefined && (typeof reason !== 'string' || [...reason].length > 200)))
      throw new Error('approve 写 {runId, decision: "once" | "session" | "deny", reason? 可不写（最多 200 字）}');
    if (Object.keys(input).length) throw new Error('带 approve 时不带 args');
    const taken = control.take(runId);
    if (!taken.found) {
      if (taken.why === 'expired') { const events = deps.runs?.bind(runId, taken.run.path, taken.run.version); events?.emit('expired', { index: taken.run.gate.index, step: taken.run.gate.action }); events?.emit('end', { reason: 'expired' }); }
      const text = taken.why === 'expired' ? '等回答等了十分钟，这次运行过期了，没有做任何事。' : '没有这个停在批准前的运行：可能已经继续过、过期了，或者进程重启过。';
      return { text: `${JSON.stringify({ status: taken.why, runId, path })}\n${text}要做得重新 procedure_run。` };
    }
    const run = taken.run;
    if (run.path !== path) { control.pause(run); throw new Error(`runId 是 ${run.path} 那次运行的，不是 ${path} 的`); }
    const events = deps.runs?.bind(runId, path, run.version), why = typeof reason === 'string' ? reason : undefined;
    if (decision === 'deny') {
      events?.emit('denied', { step: run.gate.action, index: run.gate.index, reason: why });
      events?.emit('end', { reason: 'denied' });
      deps.library.note(path, false, cut(`第 ${run.gate.step} 步人没有批准${why ? `：${why}` : ''}`, 200));
      return { text: `${JSON.stringify({ status: 'denied', runId, path, step: run.gate.step })}\n人没有批准这一步，这次运行到此为止，没有做这一步和后面的步骤。` };
    }
    if (decision === 'session') control.approveSession(path);
    events?.emit('approved', { step: run.gate.action, index: run.gate.index, reason: why });
    return runStored(path, run.input, signal, { run, decision });
  }
}
