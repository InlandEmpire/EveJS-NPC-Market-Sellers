# -*- coding: utf-8 -*-
"""NPC Market Sellers - in-game companion. EVE client, Python 2.7.

Delivered by the EveJS Launcher's shared Mods menu (clientMenu entrypoint),
so nothing in the game client is patched on disk. The Launcher runs this file
once a character is in space or docked, in its own namespace with `sm` and
`session`, and calls `cleanup()` on logout, character change or reconnect.

It adds:
  * Mods -> NPC Market Sellers: a window listing your buy orders with their
    fair price, chance per check and next batch size, recent NPC sales, and
    the server's settings (editable by the server owner / GMs).
  * A fair-price panel in the market's Buy window (advanced buy order and
    simple buy), much like NPC Market Buyers does for Sell Items.

Everything here only reads from the client UI; buying stays the game's own.
All server calls go to marketProxy.NpcSellers* (see lib/rpc.js).
"""
import json as _nms_json
import math as _nms_math
import time as _nms_time
import traceback as _nms_traceback

import blue as _nms_blue
import uthread as _nms_uthread
import evejs_mod_menu as _nms_mods
import __builtin__ as _nms_builtins

_NMS_ID = 'npc-market-sellers'
_NMS_OWNER_SLOT = '_evejs_npc_market_sellers_v1'
_NMS_LABELS = {
    'en': u'NPC Market Sellers', 'de': u'NPC-Marktverkäufer', 'fr': u'Vendeurs PNJ',
    'es': u'Vendedores NPC', 'ru': u'Продавцы NPC',
    'zh_CN': u'NPC市场卖家', 'ja': u'NPC市場販売者',
    'ko': u'NPC 시장 판매자',
}

_TEAL = (0.32, 0.88, 0.86, 1.0)
_WHITE = (0.88, 0.93, 0.95, 1.0)
_MUTED = (0.58, 0.68, 0.73, 1.0)
_AMBER = (1.0, 0.68, 0.31, 1.0)
_GREEN = (0.35, 0.95, 0.66, 1.0)
_RED = (1.0, 0.36, 0.38, 1.0)
_BORDER = (0.24, 0.39, 0.43, 0.5)
_PANEL = (0.045, 0.073, 0.089, 0.85)

_REASONS = {
    'eligible': u'',
    'lowball': u'Bid is below {floor}% of the fair price: NPC sellers will not fill it. Raise the bid.',
    'zero_chance': u'The chance per check is set to 0 on this server.',
    'no_reference': u'No fair price is known for this item, so NPC sellers skip it.',
    'corporation': u'Corporation buy orders are not filled on this server.',
    'excluded_type': u'This item is excluded from NPC sellers on this server.',
    'disabled': u'NPC sellers are paused on this server.',
}

_SOURCES = {'eveAverage': u'EVE average', 'local': u'local market'}


# ---------------------------------------------------------------- helpers

def _nms_log(where):
    try:
        print('NPC_MARKET_SELLERS:ERROR:' + where)
        _nms_traceback.print_exc()
    except Exception:
        pass


def _nms_u(value):
    if value is None:
        return u''
    try:
        if isinstance(value, unicode):
            return value
        if isinstance(value, str):
            return value.decode('utf-8', 'replace')
        return unicode(value)
    except NameError:
        return str(value)


def _nms_text(value):
    """Text for EVE labels, which read a small markup language."""
    return _nms_u(value).replace(u'&', u'&amp;').replace(u'<', u'&lt;').replace(u'>', u'&gt;')


def _nms_num(value, fallback=0.0):
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError):
        return fallback
    if _nms_math.isnan(number) or _nms_math.isinf(number):
        return fallback
    return number


def _nms_units(value):
    return u'{:,}'.format(int(_nms_num(value)))


def _nms_isk(value):
    return u'{:,.2f} ISK'.format(_nms_num(value))


def _nms_isk_short(value):
    amount = abs(_nms_num(value))
    sign = u'-' if _nms_num(value) < 0 else u''
    for size, suffix in ((1e12, u't'), (1e9, u'b'), (1e6, u'm'), (1e3, u'k')):
        if amount >= size:
            return u'{}{:,.2f}{} ISK'.format(sign, amount / size, suffix)
    return u'{}{:,.2f} ISK'.format(sign, amount)


def _nms_percent(value, digits=1):
    return (u'{:.' + str(digits) + u'f}%').format(_nms_num(value))


def _nms_duration(minutes):
    minutes = _nms_num(minutes)
    if minutes < 1:
        return u'under a minute'
    if minutes < 90:
        return u'{} min'.format(int(round(minutes)))
    hours = minutes / 60.0
    if hours < 36:
        return u'{:.1f} h'.format(hours)
    return u'{:.1f} days'.format(hours / 24.0)


def _nms_clock(ms):
    try:
        return _nms_u(_nms_time.strftime('%Y-%m-%d %H:%M', _nms_time.localtime(_nms_num(ms) / 1000.0)))
    except Exception:
        return u'?'


def _nms_type_name(typeID):
    try:
        import evetypes
        return _nms_u(evetypes.GetName(int(typeID)))
    except Exception:
        return u'Type {}'.format(typeID)


def _nms_location_name(locationID):
    try:
        return _nms_u(cfg.evelocations.Get(int(locationID)).name)
    except Exception:
        return u'Location {}'.format(locationID)


def _nms_source(name):
    return _SOURCES.get(name, _nms_u(name or u'?'))


def _nms_reason_text(preview, status):
    reason = preview.get('reason') or 'eligible'
    floor = _nms_num((status or {}).get('minimumPriceRatio'), 0.7) * 100
    return _REASONS.get(reason, _nms_u(reason)).format(floor=int(round(floor)))


def _nms_expected(preview, status):
    checks = preview.get('expectedChecks')
    interval = _nms_num((status or {}).get('tickIntervalMs'), 900000) / 60000.0
    if not checks:
        return u''
    return _nms_duration(_nms_num(checks) * interval)


# ------------------------------------------------------------- controller

class _NmsUiError(Exception):
    pass


class _NmsController(object):
    """One per character session. A stale controller can never act."""

    def __init__(self):
        self.active = True
        self.characterID = getattr(session, 'charid', None)
        self.generation = 0
        self.windowClass = None
        self.advisor = None
        self.registration = None
        self.lastStatus = {}

    def current(self):
        return self.active and getattr(_nms_builtins, _NMS_OWNER_SLOT, None) is self

    def usable(self):
        return (self.current() and bool(self.characterID)
                and getattr(session, 'charid', None) == self.characterID)

    def spawn(self, function, *args):
        generation = self.generation

        def guarded():
            try:
                if self.usable() and generation == self.generation:
                    function(*args)
            except Exception:
                _nms_log('task')
        return _nms_uthread.new(guarded)

    def sleep(self, milliseconds):
        _nms_blue.pyos.synchro.SleepWallclock(milliseconds)

    def request(self, method, payload=None):
        if not self.usable():
            raise _NmsUiError(u'Your character session changed. Reopen the window.')
        generation = self.generation
        remote = sm.RemoteSvc('marketProxy')
        result = getattr(remote, 'NpcSellers' + method)(_nms_json.dumps(payload or {}))
        if not self.usable() or generation != self.generation:
            raise _NmsUiError(u'Your character session changed. Reopen the window.')
        try:
            response = _nms_json.loads(result)
        except Exception:
            raise _NmsUiError(u'The server sent an unreadable answer. Is NPC Market Sellers enabled on the server?')
        if not isinstance(response, dict) or not response.get('success'):
            message = response.get('message') if isinstance(response, dict) else None
            error = _NmsUiError(_nms_u(message or u'The server refused the request.'))
            error.code = response.get('code') if isinstance(response, dict) else None
            raise error
        if isinstance(response.get('status'), dict):
            self.lastStatus = response['status']
        return response

    def open_window(self):
        if not self.usable():
            return
        if self.windowClass is None:
            self.windowClass = _nms_make_window(self)
        self.windowClass.Open()

    def close(self):
        if not self.active:
            return
        self.active = False
        self.generation += 1
        if self.advisor is not None:
            try:
                self.advisor.close()
            except Exception:
                _nms_log('advisor-close')
            self.advisor = None
        if self.windowClass is not None:
            try:
                self.windowClass.CloseIfOpen()
            except Exception:
                _nms_log('window-close')
            self.windowClass = None
        if self.registration is not None:
            try:
                self.registration.close()
            except Exception:
                pass
            self.registration = None
        if getattr(_nms_builtins, _NMS_OWNER_SLOT, None) is self:
            try:
                delattr(_nms_builtins, _NMS_OWNER_SLOT)
            except Exception:
                pass


def _nms_error_text(error):
    if isinstance(error, _NmsUiError):
        return _nms_u(error.args[0] if error.args else u'Request failed.')
    text = _nms_u(error)
    if 'NpcSellers' in text or 'AttributeError' in text:
        return u'The server does not answer NPC Market Sellers requests. Restart the server with the mod enabled.'
    return u'Request failed: ' + text[:300]


# ------------------------------------------------------- buy window panel

class _NmsBuyAdvisor(object):
    """Adds a fair-price strip to the market's buy window.

    Hooks four methods of MarketActionWindow by wrapping them; the originals
    always run first and unchanged, and close() puts them back.
    """

    def __init__(self, owner, windowClass, autoSizeClass, labelClass, fillClass, constants):
        self.owner = owner
        self.windowClass = windowClass
        self.autoSize = autoSizeClass
        self.labelClass = labelClass
        self.fillClass = fillClass
        self.C = constants
        self.windows = {}
        self.hooks = []
        self.active = True
        self.serial = 0

    def install(self):
        cls = self.windowClass
        for name in ('LoadBuy_Detailed', 'UpdateTotals', 'Close'):
            if not callable(getattr(cls, name, None)):
                raise RuntimeError('Unsupported buy window; native buying is unaffected.')
        advisor = self

        def wrap(name, native):
            def wrapper(wnd, *args, **kwargs):
                if name == 'Close':
                    advisor.safe(advisor.detach, wnd)
                    return native(wnd, *args, **kwargs)
                before = advisor.serial
                result = native(wnd, *args, **kwargs)
                if advisor.active and advisor.owner.usable():
                    if name == 'LoadBuy_Detailed':
                        advisor.safe(advisor.attach, wnd, 'order')
                    elif name == 'TradeSimple':
                        # TradeSimple may itself open the advanced layout.
                        if advisor.serial == before:
                            advisor.safe(advisor.attach, wnd, 'simple')
                    elif name == 'UpdateTotals':
                        advisor.safe(advisor.queue, wnd)
                return result
            return wrapper

        for name in ('LoadBuy_Detailed', 'TradeSimple', 'UpdateTotals', 'Close'):
            native = getattr(cls, name, None)
            if not callable(native):
                continue
            wrapper = wrap(name, native)
            setattr(cls, name, wrapper)
            self.hooks.append((name, native, wrapper))
        return self

    def safe(self, function, *args):
        try:
            return function(*args)
        except Exception:
            _nms_log('buy-advisor')

    def alive(self, item):
        return item is not None and not getattr(item, 'destroyed', False)

    def attach(self, wnd, mode):
        self.serial += 1
        self.detach(wnd)
        if getattr(wnd, 'destroyed', False):
            return
        sr = getattr(wnd, 'sr', None)
        if mode == 'order' and getattr(sr, 'isBuy', True) is False:
            return
        main = getattr(wnd, 'mainCont', None)
        if not self.alive(main):
            return
        C = self.C
        kwargs = dict(parent=main, align=C.TOTOP, padTop=8, padBottom=4, alignMode=C.TOTOP)
        anchor = getattr(sr, 'rememberBuySettings', None) if sr is not None else None
        try:
            if self.alive(anchor) and anchor.parent is not None and anchor.parent.parent is main:
                kwargs['idx'] = list(main.children).index(anchor.parent)
        except Exception:
            pass
        strip = self.autoSize(**kwargs)
        self.fillClass(bgParent=strip, color=(0.1, 0.65, 0.65, 0.08))
        title = self.labelClass(parent=strip, align=C.TOTOP, text=u'NPC sellers: checking the fair price…',
                                fontsize=13, bold=True, color=_TEAL, padding=(8, 6, 8, 0),
                                state=C.UI_DISABLED)
        message = self.labelClass(parent=strip, align=C.TOTOP, text=u'', fontsize=12, color=_MUTED,
                                  padding=(8, 3, 8, 6), state=C.UI_DISABLED)
        self.windows[wnd] = {'strip': strip, 'title': title, 'message': message, 'mode': mode,
                             'token': 0, 'working': False, 'last': None}
        self.queue(wnd)

    def valid(self, wnd, state, token=None):
        return (self.active and self.owner.usable() and not getattr(wnd, 'destroyed', False)
                and self.windows.get(wnd) is state and self.alive(state['strip'])
                and (token is None or state['token'] == token))

    def snapshot(self, wnd, mode):
        sr = wnd.sr

        def value(name, fallback):
            control = getattr(sr, name, None)
            if not self.alive(control):
                return fallback
            try:
                return control.GetValue()
            except Exception:
                return fallback
        typeID = int(getattr(wnd, 'typeID', None) or 0)
        stationID = getattr(sr, 'stationID', None)
        remote = getattr(wnd, 'remoteBuyLocation', None)
        if remote and not getattr(session, 'stationid', None):
            stationID = remote
        current = getattr(sr, 'currentOrder', None)
        price = value('price', 0)
        if not price and current is not None:
            price = getattr(current, 'price', 0)
        return {
            'typeID': typeID,
            'price': _nms_num(price),
            'quantity': int(_nms_num(value('quantity', 1), 1)),
            'minVolume': int(_nms_num(value('quantityMin', 1), 1)),
            'duration': int(_nms_num(value('duration', 0))) if mode == 'order' else 0,
            'stationID': int(_nms_num(stationID)),
            'regionID': int(_nms_num(getattr(session, 'regionid', 0))),
            'isCorp': bool(value('usecorp', False)),
            'mode': mode,
        }

    def queue(self, wnd):
        state = self.windows.get(wnd)
        if state is None or not self.valid(wnd, state):
            return
        state['token'] += 1
        if not state['working']:
            state['working'] = True
            self.owner.spawn(self.work, wnd, state)

    def work(self, wnd, state):
        try:
            while self.valid(wnd, state):
                token = state['token']
                self.owner.sleep(350)
                if not self.valid(wnd, state):
                    return
                if state['token'] != token:
                    continue
                snapshot = self.snapshot(wnd, state['mode'])
                if not snapshot['typeID']:
                    return
                if snapshot == state['last']:
                    return
                try:
                    response = self.owner.request('Quote', snapshot)
                    if self.valid(wnd, state, token):
                        state['last'] = snapshot
                        self.show(state, snapshot, response.get('preview') or {}, response.get('status') or {})
                        return
                except Exception as error:
                    if self.valid(wnd, state, token):
                        state['title'].text = u'NPC sellers: price advice unavailable'
                        state['message'].text = _nms_text(_nms_error_text(error))
                        state['message'].color = _AMBER
                        return
        finally:
            state['working'] = False

    def show(self, state, snapshot, preview, status):
        reference = preview.get('referencePrice')
        if reference:
            title = u'NPC sellers · fair price {} ({})'.format(_nms_isk(reference), _nms_source(preview.get('referenceSource')))
        else:
            title = u'NPC sellers · no fair price known for this item'
        lines = []
        warn = False
        reason = preview.get('reason') or 'eligible'
        if snapshot['mode'] == 'simple' or preview.get('immediate'):
            if reference and snapshot['price'] > 0:
                lines.append(u'This price is {} of the fair price.'.format(_nms_percent(preview.get('pricePercent'))))
            lines.append(u'Immediate purchases buy from existing sell orders. NPC sellers fill buy orders that stay '
                         u'on the market: use Advanced and pick a duration to place one.')
        elif preview.get('noPrice'):
            lines.append(u'Enter a bid price to see the chance that NPC sellers fill it.')
        else:
            if reference:
                lines.append(u'Your bid is {} of the fair price.'.format(_nms_percent(preview.get('pricePercent'))))
            if reason == 'eligible' or reason == 'disabled':
                interval = _nms_num(status.get('tickIntervalMs'), 900000) / 60000.0
                lines.append(u'Chance per check: {} (a check runs every {}). A successful check delivers '
                             u'{} to {} units.'.format(_nms_percent(preview.get('chancePercent')),
                                                       _nms_duration(interval),
                                                       _nms_units(preview.get('minBatch')),
                                                       _nms_units(preview.get('maxBatch'))))
                expected = _nms_expected(preview, status)
                if expected:
                    lines.append(u'First delivery expected after about {}.'.format(expected))
                full = _nms_num(status.get('fullChancePriceRatio'), 1.0)
                if reference and _nms_num(preview.get('pricePercent')) < full * 100 - 0.05:
                    lines.append(u'Bid {} or more for the full chance.'.format(_nms_isk(reference * full)))
            if reason != 'eligible':
                lines.append(_nms_reason_text(preview, status))
                warn = True
        state['title'].text = _nms_text(title)
        state['title'].color = _AMBER if warn or not reference else _TEAL
        state['message'].text = _nms_text(u'\n'.join(lines))
        state['message'].color = _AMBER if warn else _MUTED
        state['strip'].hint = _nms_text(u'\n'.join([title] + lines))

    def detach(self, wnd):
        state = self.windows.pop(wnd, None)
        if state is None:
            return
        state['token'] += 1
        if self.alive(state['strip']):
            state['strip'].Close()

    def close(self):
        if not self.active:
            return
        self.active = False
        for wnd in list(self.windows):
            self.safe(self.detach, wnd)
        for name, native, wrapper in reversed(self.hooks):
            if getattr(self.windowClass, name, None) is wrapper:
                setattr(self.windowClass, name, native)
        self.hooks = []


def _nms_install_buy_advisor(owner):
    from eve.client.script.ui.shared.market.buyThisTypeWindow import MarketActionWindow
    from carbonui.primitives.containerAutoSize import ContainerAutoSize
    from carbonui.primitives.fill import Fill
    from eve.client.script.ui.control.eveLabel import Label
    from carbonui import uiconst
    advisor = _NmsBuyAdvisor(owner, MarketActionWindow, ContainerAutoSize, Label, Fill, uiconst)
    try:
        return advisor.install()
    except Exception:
        advisor.close()
        raise


# ------------------------------------------------------------------ window

def _nms_make_window(owner):
    from carbonui import uiconst as C
    from carbonui.control.window import Window
    from carbonui.control.button import Button
    from carbonui.control.combo import Combo
    from carbonui.control.scrollContainer import ScrollContainer
    from carbonui.control.singlelineedits.singleLineEditInteger import SingleLineEditInteger
    from carbonui.control.singlelineedits.singleLineEditText import SingleLineEditText
    from carbonui.primitives.container import Container
    from carbonui.primitives.fill import Fill
    from carbonui.primitives.frame import Frame
    from eve.client.script.ui.control.eveLabel import Label
    from eve.client.script.ui.control.eveIcon import Icon

    def label(parent, text, **kwargs):
        kwargs.setdefault('align', C.TOTOP)
        kwargs.setdefault('fontsize', 14)
        kwargs.setdefault('state', C.UI_DISABLED)
        kwargs.setdefault('color', _WHITE)
        return Label(parent=parent, text=_nms_text(text), **kwargs)

    def item_icon(parent, typeID, size):
        box = Container(parent=parent, align=C.TOPLEFT, left=6, top=8, width=size, height=size, state=C.UI_DISABLED)
        Frame(bgParent=box, color=_BORDER)
        try:
            Icon(parent=box, typeID=int(typeID), ignoreSize=True, align=C.TOALL, state=C.UI_DISABLED)
        except Exception:
            label(box, u'?', align=C.CENTER, color=_MUTED)
        return box

    def bar(parent, fraction, color):
        track = Container(parent=parent, align=C.TOTOP, height=6, padTop=5, padRight=12, state=C.UI_DISABLED)
        Fill(bgParent=track, color=(0.09, 0.14, 0.17, 1.0))
        fraction = max(0.0, min(1.0, _nms_num(fraction)))
        if fraction > 0:
            Fill(parent=track, align=C.TOLEFT_PROP, width=fraction, color=color, state=C.UI_DISABLED)
        return track

    class NpcMarketSellersWindow(Window):
        default_windowID = 'EveJSNpcMarketSellersV1'
        default_caption = u'NPC Market Sellers'
        default_width = 1180
        default_height = 760
        default_minSize = (940, 560)
        default_isStackable = False
        default_scope = C.SCOPE_INGAME

        def ApplyAttributes(self, attributes):
            Window.ApplyAttributes(self, attributes)
            self._generation = owner.generation
            self._page = 'orders'
            self._busy = False
            self._queued = False
            self._serial = 0
            self._state = {}
            self._editors = {}
            self._loaded = {}
            self._discardArmed = False
            self._fetchedAt = 0.0
            self._statusTime = None
            Fill(bgParent=self.content, color=(0.025, 0.043, 0.055, 0.98))
            head = Container(parent=self.content, align=C.TOTOP, height=86, padding=(20, 12, 20, 6))
            label(head, u'NPC MARKET SELLERS', fontsize=22, bold=True, color=_TEAL)
            label(head, u'NPC sellers fill your buy orders in random batches when your bid is fair.',
                  fontsize=13, color=_MUTED, padTop=2)
            self.statusLabel = label(head, u'Loading…', fontsize=14, padTop=8, maxLines=2)
            Fill(parent=self.content, align=C.TOTOP, height=1, color=_BORDER, state=C.UI_DISABLED)
            footer = Container(parent=self.content, align=C.TOBOTTOM, height=56, padding=(20, 8, 20, 12))
            Fill(parent=footer, align=C.TOTOP, height=1, color=_BORDER, state=C.UI_DISABLED)
            row = Container(parent=footer, align=C.TOTOP, height=34, padTop=8)
            self.tabs = {}
            for key, text in (('orders', u'My buy orders'), ('activity', u'Recent NPC sales'),
                              ('settings', u'Settings')):
                tab = Button(parent=row, align=C.TOLEFT, label=text, padRight=8,
                             func=self._PageCallback(key))
                self.tabs[key] = (tab, Fill(parent=tab, align=C.TOBOTTOM, height=2, color=_TEAL,
                                           state=C.UI_DISABLED))
            Button(parent=row, align=C.TORIGHT, label=u'Close', func=self._CloseClicked, padLeft=8)
            self.saveButton = Button(parent=row, align=C.TORIGHT, label=u'Save settings',
                                     func=self._SaveClicked, padLeft=8)
            self.reloadButton = Button(parent=row, align=C.TORIGHT, label=u'Reload',
                                       func=self._ReloadClicked, padLeft=8)
            self.runButton = Button(parent=row, align=C.TORIGHT, label=u'Run a check now',
                                    func=self._RunClicked, padLeft=8)
            self.refreshButton = Button(parent=row, align=C.TORIGHT, label=u'Refresh',
                                        func=self._RefreshClicked, padLeft=8)
            self.notice = label(self.content, u'', align=C.TOBOTTOM, padding=(20, 4, 20, 4),
                                fontsize=13, color=_MUTED, maxLines=2)
            self.body = Container(parent=self.content, align=C.TOALL, padding=(20, 10, 20, 4))
            self._SyncButtons()
            self.Refresh()
            owner.spawn(self.Poll, self._generation)

        # -- plumbing

        def Valid(self):
            return not self.destroyed and owner.usable() and self._generation == owner.generation

        def _PageCallback(self, key):
            return lambda *args: self.SelectPage(key)

        def _CloseClicked(self, *args):
            self.CloseByUser()

        def _RefreshClicked(self, *args):
            self.Refresh()

        def _ReloadClicked(self, *args):
            self._editors = {}
            self.Refresh()

        def _SaveClicked(self, *args):
            owner.spawn(self.SaveSettings)

        def _RunClicked(self, *args):
            owner.spawn(self.RunNow)

        def SetNotice(self, text, error=False):
            if self.Valid():
                self.notice.text = _nms_text(text)
                self.notice.color = _AMBER if error else _MUTED

        def _SyncButtons(self):
            settings = self._page == 'settings'
            staff = bool(self._state.get('canConfigure'))
            self.saveButton.state = (C.UI_NORMAL if staff else C.UI_DISABLED) if settings else C.UI_HIDDEN
            self.reloadButton.state = C.UI_NORMAL if settings else C.UI_HIDDEN
            self.refreshButton.state = C.UI_HIDDEN if settings else C.UI_NORMAL
            self.runButton.state = C.UI_NORMAL if (staff and self._page == 'orders') else C.UI_HIDDEN
            for key, (tab, line) in self.tabs.items():
                line.state = C.UI_DISABLED if key == self._page else C.UI_HIDDEN

        def Dirty(self):
            if self._page != 'settings' or not self._editors:
                return False
            try:
                return bool(self.ChangedValues())
            except ValueError:
                return True

        def SelectPage(self, key):
            if key == self._page:
                return
            if self.Dirty() and not self._discardArmed:
                self._discardArmed = True
                self.SetNotice(u'You have unsaved settings. Click the tab again to discard them, or Save.', True)
                return
            self._discardArmed = False
            self._editors = {}
            self._page = key
            self._SyncButtons()
            self.Refresh()

        def Refresh(self, *args):
            if not self.Valid():
                return
            if self._busy:
                self._queued = True
                return
            self._busy = True
            self._serial += 1
            owner.spawn(self.RefreshWork, self._serial)

        def RefreshWork(self, serial):
            try:
                state = owner.request('GetState')
                if not self.Valid() or serial != self._serial:
                    return
                self._state = state
                self._fetchedAt = _nms_time.time()
                self.RenderStatus()
                if self._page == 'orders':
                    result = owner.request('GetOrders')
                    if self.Valid() and serial == self._serial:
                        self.RenderOrders(result)
                elif self._page == 'activity':
                    result = owner.request('Activity', {'limit': 200})
                    if self.Valid() and serial == self._serial:
                        self.RenderActivity(result)
                else:
                    self.RenderSettings()
                self._SyncButtons()
            except Exception as error:
                self.SetNotice(_nms_error_text(error), True)
                if self.Valid() and not self._state:
                    self.statusLabel.text = _nms_text(u'Not connected to NPC Market Sellers on the server.')
                    self.statusLabel.color = _RED
            finally:
                self._busy = False
                if self._queued and self.Valid():
                    self._queued = False
                    self.Refresh()

        def Poll(self, generation):
            ticks = 0
            while self.Valid() and generation == self._generation:
                owner.sleep(1000)
                if not self.Valid():
                    return
                ticks += 1
                try:
                    self.RenderStatus()
                except Exception:
                    pass
                # Lists refresh once a minute; the settings form never
                # refreshes underneath an edit.
                if ticks % 60 == 0 and self._page != 'settings' and not self._busy:
                    self.Refresh()

        # -- status line

        def RenderStatus(self):
            status = self._state.get('status') or {}
            if not status:
                return
            parts = []
            color = _WHITE
            if status.get('loadError'):
                parts.append(u'Settings file could not be read; NPC sellers are off.')
                color = _RED
            elif not status.get('enabled'):
                parts.append(u'Paused: NPC sellers are switched off.')
                color = _AMBER
            elif status.get('selfCheckOk') is False:
                parts.append(u'Inactive: ' + u'; '.join(_nms_u(p) for p in (status.get('problems') or [])))
                color = _RED
            else:
                parts.append(u'Active' + (u' (DRY RUN: nothing is delivered)' if status.get('dryRun') else u''))
                if status.get('dryRun'):
                    color = _AMBER
            if status.get('enabled') and status.get('nextTickAtMs'):
                elapsed = _nms_time.time() - self._fetchedAt
                left = (_nms_num(status.get('nextTickAtMs')) - _nms_num(status.get('serverNowMs'))) / 1000.0 - elapsed
                if status.get('checking'):
                    parts.append(u'checking now')
                elif left > 0:
                    parts.append(u'next check in {}:{:02d}'.format(int(left // 60), int(left % 60)))
                else:
                    parts.append(u'next check due')
            parts.append(u'check every {}'.format(_nms_duration(_nms_num(status.get('tickIntervalMs')) / 60000.0)))
            if status.get('priceCheck'):
                parts.append(u'fair price: ' + {'auto': u'EVE average, then local market',
                                                'eveAverage': u'EVE average',
                                                'local': u'local market'}.get(status.get('referenceSource'), u'?'))
            else:
                parts.append(u'price check off (flat {} chance)'.format(
                    _nms_percent(_nms_num(status.get('chanceAtReference')) * 100, 0)))
            if status.get('offlineCatchUp'):
                pending = int(_nms_num(status.get('pendingCatchUpChecks')))
                parts.append(u'offline catch-up on' + (u' ({} checks queued)'.format(pending) if pending else u''))
            if status.get('configWarning'):
                parts.append(_nms_u(status.get('configWarning')))
                color = _AMBER
            text = _nms_text(u'  ·  '.join(parts))
            if text != self._statusTime:
                self._statusTime = text
                self.statusLabel.text = text
                self.statusLabel.color = color

        # -- orders

        def RenderOrders(self, result):
            self.body.Flush()
            orders = result.get('orders') or []
            summary = result.get('summary') or {}
            status = result.get('status') or self._state.get('status') or {}
            top = Container(parent=self.body, align=C.TOTOP, height=30)
            label(top, u'{} open buy order{}  ·  {} in escrow  ·  {} units still wanted  ·  '
                       u'NPC sellers delivered {} units ({})'.format(
                           _nms_units(summary.get('count')), u'' if summary.get('count') == 1 else u's',
                           _nms_isk_short(summary.get('escrowISK')), _nms_units(summary.get('wantedUnits')),
                           _nms_units(summary.get('filledUnits')), _nms_isk_short(summary.get('filledISK'))),
                  fontsize=14, color=_MUTED, maxLines=2)
            columns = ((u'Item / station', .27), (u'Your bid', .14), (u'Fair price', .14),
                       (u'Chance per check', .15), (u'Remaining', .15), (u'Next batch', .15))
            header = Container(parent=self.body, align=C.TOTOP, height=24)
            for text, width in columns:
                cell = Container(parent=header, align=C.TOLEFT_PROP, width=width)
                label(cell, text, fontsize=12, color=_MUTED, padLeft=8)
            scroll = ScrollContainer(parent=self.body, align=C.TOALL)
            if not orders:
                label(scroll, u'You have no open buy orders. Place one in the market (Buy, then Advanced, '
                              u'with a duration) and NPC sellers will start filling it.',
                      padding=16, color=_MUTED, maxLines=4)
            for order in orders:
                self.OrderRow(scroll, order, columns, status)
            if result.get('truncated'):
                label(scroll, u'Only the first 200 orders are shown.', color=_MUTED, padding=8)
            if not self.Dirty():
                self.SetNotice(u'Hover a row for details. Chances are per check; a check gives every order one roll.')

        def OrderRow(self, parent, order, columns, status):
            preview = order.get('preview') or {}
            stats = order.get('stats') or {}
            reason = preview.get('reason') or 'eligible'
            remaining = _nms_num(order.get('remaining'))
            entered = _nms_num(order.get('entered'))
            panel = Container(parent=parent, align=C.TOTOP, height=80, padBottom=4, state=C.UI_NORMAL,
                              clipChildren=True)
            Fill(bgParent=panel, color=_PANEL)
            Frame(bgParent=panel, color=_BORDER)
            cells = [Container(parent=panel, align=C.TOLEFT_PROP, width=width) for text, width in columns]
            # item
            item_icon(cells[0], order.get('typeID'), 40)
            names = Container(parent=cells[0], align=C.TOALL, padding=(54, 8, 6, 0))
            label(names, _nms_type_name(order.get('typeID')), bold=True, maxLines=1)
            label(names, _nms_location_name(order.get('stationID')), fontsize=12, color=_MUTED, maxLines=1, padTop=2)
            label(names, u'Order {}{}'.format(order.get('orderID'), u'  ·  settling a fill' if order.get('settling') else u''),
                  fontsize=11, color=_MUTED, maxLines=1, padTop=2)
            # bid
            label(cells[1], _nms_isk(order.get('price')), padding=(8, 10, 4, 0), maxLines=1)
            if preview.get('pricePercent') is not None:
                label(cells[1], u'{} of fair'.format(_nms_percent(preview.get('pricePercent'))), fontsize=12,
                      color=_AMBER if reason == 'lowball' else _MUTED, padding=(8, 2, 4, 0), maxLines=1)
            # reference
            if preview.get('referencePrice'):
                label(cells[2], _nms_isk(preview.get('referencePrice')), padding=(8, 10, 4, 0), maxLines=1)
                label(cells[2], _nms_source(preview.get('referenceSource')), fontsize=12, color=_MUTED,
                      padding=(8, 2, 4, 0), maxLines=1)
            else:
                label(cells[2], u'unknown', color=_AMBER, padding=(8, 10, 4, 0))
            # chance
            eligible = reason in ('eligible', 'disabled')
            label(cells[3], _nms_percent(preview.get('chancePercent')) if eligible else u'none',
                  bold=True, color=_TEAL if reason == 'eligible' else _AMBER, padding=(8, 10, 4, 0), maxLines=1)
            expected = _nms_expected(preview, status) if eligible else u''
            label(cells[3], (u'first fill ~' + expected) if expected else _nms_reason_text(preview, status),
                  fontsize=11, color=_MUTED if eligible else _AMBER, padding=(8, 2, 4, 0), maxLines=3)
            # remaining
            label(cells[4], u'{} / {}'.format(_nms_units(remaining), _nms_units(entered) if entered else u'?'),
                  padding=(8, 10, 4, 0), maxLines=1)
            box = Container(parent=cells[4], align=C.TOTOP, height=12, padLeft=8)
            bar(box, remaining / entered if entered else 0.0, _TEAL)
            if stats.get('units'):
                label(cells[4], u'NPCs sold {} ({})'.format(_nms_units(stats.get('units')), _nms_isk_short(stats.get('isk'))),
                      fontsize=11, color=_GREEN, padding=(8, 0, 4, 0), maxLines=1)
            # batch
            if eligible and preview.get('maxBatch'):
                label(cells[5], u'{} – {} units'.format(_nms_units(preview.get('minBatch')), _nms_units(preview.get('maxBatch'))),
                      padding=(8, 10, 4, 0), maxLines=1)
                label(cells[5], u'per successful check', fontsize=11, color=_MUTED, padding=(8, 2, 4, 0), maxLines=1)
            else:
                label(cells[5], u'—', color=_MUTED, padding=(8, 10, 4, 0))
            # tooltip
            lines = [u'{}  (order {})'.format(_nms_type_name(order.get('typeID')), order.get('orderID')),
                     _nms_location_name(order.get('stationID')),
                     u'Bid: {} for {} of {} units (min. {} per fill)'.format(
                         _nms_isk(order.get('price')), _nms_units(remaining), _nms_units(entered) if entered else u'?',
                         _nms_units(order.get('minVolume') or 1))]
            if preview.get('referencePrice'):
                lines.append(u'Fair price: {} ({}), your bid is {} of it'.format(
                    _nms_isk(preview.get('referencePrice')), _nms_source(preview.get('referenceSource')),
                    _nms_percent(preview.get('pricePercent'))))
            if eligible:
                lines.append(u'Chance per check: {}; a fill delivers {} to {} units'.format(
                    _nms_percent(preview.get('chancePercent')), _nms_units(preview.get('minBatch')), _nms_units(preview.get('maxBatch'))))
            if reason != 'eligible':
                lines.append(_nms_reason_text(preview, status))
            if stats.get('fills'):
                lines.append(u'NPC sellers so far: {} fills, {} units, {} (last {})'.format(
                    _nms_units(stats.get('fills')), _nms_units(stats.get('units')), _nms_isk(stats.get('isk')),
                    _nms_clock(stats.get('lastFillAtMs'))))
            if order.get('durationDays'):
                lines.append(u'Duration: {} days, issued {}'.format(_nms_units(order.get('durationDays')), _nms_u(order.get('issuedAt'))[:16].replace(u'T', u' ')))
            panel.hint = _nms_text(u'\n'.join(lines))

        # -- activity

        def RenderActivity(self, result):
            self.body.Flush()
            entries = result.get('activity') or []
            totals = result.get('totals') or {}
            top = Container(parent=self.body, align=C.TOTOP, height=30)
            label(top, u'Last 30 days, newest first. Server total since install: {} fills, {} units, {}.'.format(
                _nms_units(totals.get('fills')), _nms_units(totals.get('units')), _nms_isk_short(totals.get('isk'))),
                fontsize=14, color=_MUTED, maxLines=2)
            columns = ((u'Time', .13), (u'Item / station', .33), (u'Delivered', .16), (u'Price paid', .19),
                       (u'Odds at the time', .19))
            header = Container(parent=self.body, align=C.TOTOP, height=24)
            for text, width in columns:
                cell = Container(parent=header, align=C.TOLEFT_PROP, width=width)
                label(cell, text, fontsize=12, color=_MUTED, padLeft=8)
            scroll = ScrollContainer(parent=self.body, align=C.TOALL)
            if not entries:
                label(scroll, u'No NPC sales yet. They appear here as NPC sellers fill your buy orders.',
                      padding=16, color=_MUTED)
            for entry in entries:
                panel = Container(parent=scroll, align=C.TOTOP, height=58, padBottom=3, state=C.UI_NORMAL,
                                  clipChildren=True)
                Fill(bgParent=panel, color=_PANEL)
                cells = [Container(parent=panel, align=C.TOLEFT_PROP, width=width) for text, width in columns]
                label(cells[0], _nms_clock(entry.get('at')), fontsize=13, color=_MUTED, padding=(8, 10, 4, 0), maxLines=1)
                if entry.get('offline'):
                    label(cells[0], u'offline catch-up', fontsize=11, color=_AMBER, padding=(8, 2, 4, 0))
                item_icon(cells[1], entry.get('typeID'), 34)
                names = Container(parent=cells[1], align=C.TOALL, padding=(48, 8, 6, 0))
                label(names, _nms_type_name(entry.get('typeID')), bold=True, fontsize=13, maxLines=1)
                label(names, _nms_location_name(entry.get('stationID')), fontsize=11, color=_MUTED, maxLines=1, padTop=2)
                label(cells[2], u'+{} units'.format(_nms_units(entry.get('quantity'))), bold=True, color=_GREEN,
                      padding=(8, 10, 4, 0), maxLines=1)
                label(cells[2], u'{} still wanted'.format(_nms_units(entry.get('remainingAfter'))), fontsize=11,
                      color=_MUTED, padding=(8, 2, 4, 0), maxLines=1)
                label(cells[3], _nms_isk(entry.get('isk')), padding=(8, 10, 4, 0), maxLines=1)
                label(cells[3], u'{} each'.format(_nms_isk(entry.get('price'))), fontsize=11, color=_MUTED,
                      padding=(8, 2, 4, 0), maxLines=1)
                label(cells[4], u'{} chance'.format(_nms_percent(entry.get('chancePercent'))), padding=(8, 10, 4, 0), maxLines=1)
                if entry.get('referencePrice'):
                    label(cells[4], u'fair {} ({})'.format(_nms_isk_short(entry.get('referencePrice')),
                                                          _nms_source(entry.get('referenceSource'))),
                          fontsize=11, color=_MUTED, padding=(8, 2, 4, 0), maxLines=1)
                panel.hint = _nms_text(u'Order {}: NPC sellers delivered {} units at {} ({}).'.format(
                    entry.get('orderID'), _nms_units(entry.get('quantity')), _nms_isk(entry.get('price')),
                    _nms_isk(entry.get('isk'))))
            self.SetNotice(u'Paid from the ISK your buy order already holds in escrow. Items land in the order\'s station hangar.')

        # -- settings

        def RenderSettings(self):
            self.body.Flush()
            self._editors = {}
            self._discardArmed = False
            state = self._state
            values = state.get('values') or {}
            self._loaded = dict(values)
            fields = state.get('fields') or []
            allowed = bool(state.get('canConfigure'))
            scroll = ScrollContainer(parent=self.body, align=C.TOALL)
            self._scroll = scroll
            intro = (u'These are the server\'s settings and apply to every player. Changes apply from the next check.'
                     if allowed else
                     u'Read only: only the server owner or a GM can change these. They can also be edited in the '
                     u'EveJS Launcher (Mods → NPC Market Sellers → Configure).')
            label(scroll, intro, fontsize=13, color=_MUTED if allowed else _AMBER, maxLines=3, padBottom=6)
            if state.get('readError'):
                label(scroll, u'The settings file has an error: ' + _nms_u(state.get('readError')), color=_RED,
                      maxLines=3, padBottom=6)
            for group in state.get('groups') or []:
                members = [f for f in fields if f.get('group') == group.get('id')]
                if not members:
                    continue
                section = Container(parent=scroll, align=C.TOTOP, height=36, padTop=8)
                Fill(parent=section, align=C.TOTOP, height=1, color=_BORDER, state=C.UI_DISABLED)
                label(section, group.get('label'), fontsize=15, bold=True, color=_TEAL, padTop=8)
                for field in members:
                    self.SettingRow(scroll, field, values.get(field.get('id')), allowed)
            self.SetNotice(u'Hover a setting for an explanation.' if allowed else u'You can view, but not change, these settings.')

        def SettingRow(self, parent, field, value, allowed):
            key = field.get('id')
            kind = field.get('type')
            row = Container(parent=parent, align=C.TOTOP, height=58, padBottom=2, state=C.UI_NORMAL)
            row.hint = _nms_text(field.get('help') or u'')
            names = Container(parent=row, align=C.TOALL, padding=(4, 6, 360, 0))
            title = _nms_u(field.get('label'))
            if field.get('advanced'):
                title += u'  (advanced)'
            label(names, title, fontsize=14, maxLines=1)
            label(names, field.get('help') or u'', fontsize=11, color=_MUTED, maxLines=2, padTop=2)
            if kind == 'boolean':
                control = Combo(parent=row, align=C.TOPRIGHT, top=8, width=330,
                                options=[(u'On', True), (u'Off', False)], select=bool(value))
            elif kind == 'choice':
                options = [(_nms_u(c.get('label')), c.get('value')) for c in field.get('choices') or []]
                control = Combo(parent=row, align=C.TOPRIGHT, top=8, width=330, options=options, select=value)
            elif kind == 'integer':
                control = SingleLineEditInteger(parent=row, align=C.TOPRIGHT, top=8, width=330,
                                                setvalue=int(_nms_num(value)),
                                                minValue=int(_nms_num(field.get('minimum'), 0)),
                                                maxValue=int(_nms_num(field.get('maximum'), 2147483647)))
            elif kind == 'idList':
                text = u', '.join(_nms_u(v) for v in (value or []))
                control = SingleLineEditText(parent=row, align=C.TOPRIGHT, top=8, width=330, setvalue=text)
            else:
                control = SingleLineEditText(parent=row, align=C.TOPRIGHT, top=8, width=330,
                                             setvalue=self.NumberText(value))
            control.hint = row.hint
            control.state = C.UI_NORMAL if allowed else C.UI_DISABLED
            self._editors[key] = (control, field)

        def NumberText(self, value):
            number = _nms_num(value)
            if number == int(number):
                return _nms_u(int(number))
            return _nms_u(repr(number))

        def ReadControl(self, control, field):
            kind = field.get('type')
            raw = control.GetValue()
            if kind in ('boolean', 'choice'):
                return raw
            if kind == 'integer':
                return int(raw)
            if kind == 'idList':
                parts = [p for p in _nms_u(raw).replace(u';', u',').replace(u' ', u',').split(u',') if p.strip()]
                try:
                    return [int(p) for p in parts]
                except ValueError:
                    raise ValueError(u'{}: type IDs must be whole numbers'.format(field.get('label')))
            text = _nms_u(raw).strip().replace(u',', u'.')
            try:
                return float(text)
            except ValueError:
                raise ValueError(u'{}: "{}" is not a number'.format(field.get('label'), text))

        def ChangedValues(self):
            changed = {}
            for key, (control, field) in self._editors.items():
                if getattr(control, 'destroyed', False):
                    continue
                value = self.ReadControl(control, field)
                before = self._loaded.get(key)
                if field.get('type') in ('number', 'integer'):
                    if abs(_nms_num(value) - _nms_num(before)) < 1e-12:
                        continue
                elif field.get('type') == 'idList':
                    if sorted(value) == sorted(before or []):
                        continue
                elif value == before:
                    continue
                changed[key] = value
            return changed

        def SaveSettings(self):
            if not self.Valid() or self._page != 'settings':
                return
            try:
                changed = self.ChangedValues()
            except ValueError as error:
                self.SetNotice(_nms_u(error.args[0] if error.args else error), True)
                return
            if not changed:
                self.SetNotice(u'Nothing changed.')
                return
            self.SetNotice(u'Saving…')
            try:
                result = owner.request('Configure', {'values': changed, 'revision': self._state.get('revision')})
            except Exception as error:
                if getattr(error, 'code', None) == 'STALE_REVISION':
                    self.SetNotice(_nms_error_text(error), True)
                else:
                    self.SetNotice(u'Not saved: ' + _nms_error_text(error), True)
                return
            if not self.Valid():
                return
            self._state = result
            self._fetchedAt = _nms_time.time()
            self._statusTime = None
            self.RenderStatus()
            self.RenderSettings()
            self._SyncButtons()
            self.SetNotice(_nms_u(result.get('message') or u'Saved.'))

        def RunNow(self):
            if not self.Valid():
                return
            self.SetNotice(u'Running a check…')
            try:
                result = owner.request('RunNow')
            except Exception as error:
                self.SetNotice(_nms_error_text(error), True)
                return
            outcome = result.get('result') or {}
            if outcome.get('state') == 'ok':
                orders = outcome.get('orders', outcome.get('evaluated'))
                text = u'Check done: {} buy orders rolled, {} deliveries ({} units).'.format(
                    _nms_units(orders), _nms_units(outcome.get('fills')), _nms_units(outcome.get('units')))
                if outcome.get('offlineChecks'):
                    text += u' Replayed {} catch-up checks ({} queued).'.format(
                        _nms_units(outcome.get('offlineChecks')), _nms_units(outcome.get('offlinePending')))
                if outcome.get('unmatched'):
                    text += u' {} winning rolls could not be filled: see the server console.'.format(
                        _nms_units(outcome.get('unmatched')))
            else:
                text = u'Check result: ' + _nms_u(outcome.get('state') or u'unknown')
            self.Refresh()
            self.SetNotice(text)

    return NpcMarketSellersWindow


# ------------------------------------------------------------ registration

def _nms_start():
    previous = getattr(_nms_builtins, _NMS_OWNER_SLOT, None)
    if previous is not None:
        try:
            previous.close()
        except Exception:
            _nms_log('previous-close')
    controller = _NmsController()
    setattr(_nms_builtins, _NMS_OWNER_SLOT, controller)
    try:
        controller.advisor = _nms_install_buy_advisor(controller)
    except Exception:
        controller.advisor = None
        _nms_log('buy-advisor-install')
    return controller


def _nms_open():
    controller = getattr(_nms_builtins, _NMS_OWNER_SLOT, None)
    if controller is not None and controller.usable():
        controller.open_window()


def _nms_available():
    controller = getattr(_nms_builtins, _NMS_OWNER_SLOT, None)
    return controller is not None and controller.usable()


_nms_controller = _nms_start()
registration = _nms_mods.register(_NMS_ID, _NMS_LABELS, _nms_open, is_available=_nms_available, api_version=1)
_nms_controller.registration = registration


def cleanup():
    controller = getattr(_nms_builtins, _NMS_OWNER_SLOT, None)
    if controller is not None:
        controller.close()
    try:
        registration.close()
    except Exception:
        pass
