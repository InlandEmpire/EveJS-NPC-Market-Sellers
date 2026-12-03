# -*- coding: utf-8 -*-
"""Runs client/menu.py against stand-ins for the EVE client's UI classes.

This proves the companion's own logic (registration, window pages, settings
form, buy-window panel, cleanup) against the server's real JSON answers. It
does NOT prove the real EVE client renders it: the stand-ins accept the same
calls but draw nothing. Usage: python check_menu.py <menu.py> <fixtures.json>
Works on Python 3 (the client itself runs Python 2.7).
"""
import builtins
import json
import sys
import types

MENU, FIXTURES = sys.argv[1], sys.argv[2]
fixtures = json.load(open(FIXTURES, encoding='utf-8'))
errors = []
builtins.unicode = str  # Python 2 name used by the companion


def module(name, **attributes):
    mod = types.ModuleType(name)
    mod.__dict__.update(attributes)
    sys.modules[name] = mod
    parts = name.split('.')
    for index in range(1, len(parts)):
        parent = '.'.join(parts[:index])
        if parent not in sys.modules:
            sys.modules[parent] = types.ModuleType(parent)
    return mod


# ---- UI stand-ins

class Element(object):
    def __init__(self, **kwargs):
        self.destroyed = False
        self.children = []
        self.hint = None
        self.state = kwargs.get('state', 'normal')
        for key, value in kwargs.items():
            setattr(self, key, value)
        parent = kwargs.get('parent')
        if parent is not None:
            index = kwargs.get('idx')
            if index is None:
                parent.children.append(self)
            else:
                parent.children.insert(index, self)
        background = kwargs.get('bgParent')
        if background is not None:
            background.children.append(self)

    def Close(self):
        self.destroyed = True
        for child in list(self.children):
            child.Close()
        parent = getattr(self, 'parent', None)
        if parent is not None and self in parent.children:
            parent.children.remove(self)

    def Flush(self):
        for child in list(self.children):
            child.Close()
        self.children = []

    def texts(self):
        found = []
        text = getattr(self, 'text', None)
        if isinstance(text, str):
            found.append(text)
        for child in self.children + ([self.content] if isinstance(getattr(self, 'content', None), Element) else []):
            found.extend(child.texts())
        return found


class Valued(Element):
    def __init__(self, **kwargs):
        Element.__init__(self, **kwargs)
        self.value = kwargs.get('setvalue', kwargs.get('select'))
        options = kwargs.get('options')
        if options is not None and self.value is None:
            self.value = options[0][1]

    def GetValue(self):
        return self.value

    def SetValue(self, value):
        self.value = value


class Window(Element):
    _open = None

    def __init__(self, **kwargs):
        Element.__init__(self, **kwargs)
        self.content = Element()

    def ApplyAttributes(self, attributes):
        pass

    @classmethod
    def Open(cls):
        if cls._open is None or cls._open.destroyed:
            cls._open = cls()
            cls._open.ApplyAttributes({})
        return cls._open

    @classmethod
    def CloseIfOpen(cls):
        if cls._open is not None:
            cls._open.Close()
            cls._open = None

    def CloseByUser(self):
        self.Close()


class C(object):
    TOTOP, TOBOTTOM, TOLEFT, TORIGHT, TOALL = 'totop', 'tobottom', 'toleft', 'toright', 'toall'
    TOPLEFT, TOPRIGHT, CENTER, TOLEFT_PROP = 'topleft', 'topright', 'center', 'toleft_prop'
    UI_NORMAL, UI_DISABLED, UI_HIDDEN = 'normal', 'disabled', 'hidden'
    SCOPE_INGAME = 'ingame'


module('carbonui', uiconst=C, const=C)
module('carbonui.uiconst', **{k: v for k, v in vars(C).items() if k.isupper()})
module('carbonui.control.window', Window=Window)
module('carbonui.control.button', Button=Element)
module('carbonui.control.combo', Combo=Valued)
module('carbonui.control.scrollContainer', ScrollContainer=Element)
module('carbonui.control.singlelineedits.singleLineEditInteger', SingleLineEditInteger=Valued)
module('carbonui.control.singlelineedits.singleLineEditText', SingleLineEditText=Valued)
module('carbonui.primitives.container', Container=Element)
module('carbonui.primitives.containerAutoSize', ContainerAutoSize=Element)
module('carbonui.primitives.fill', Fill=Element)
module('carbonui.primitives.frame', Frame=Element)
module('eve.client.script.ui.control.eveLabel', Label=Element)
module('eve.client.script.ui.control.eveIcon', Icon=Element)
module('evetypes', GetName=lambda typeID: {34: 'Tritanium', 35: 'Pyerite', 36: 'Mexallon'}.get(typeID, 'Item'))


class MarketActionWindow(Element):
    """Stand-in with the attributes the real buy window keeps."""

    def __init__(self):
        Element.__init__(self)
        self.sr = types.SimpleNamespace()
        self.mainCont = Element()
        self.typeID = None
        self.remoteBuyLocation = None
        self.totals = 0

    def LoadBuy_Detailed(self, typeID, order=None, duration=None, locationID=None, forceRange=None, quantity=1):
        self.mainCont.Flush()
        self.typeID = typeID
        self.sr.stationID = 60003760
        self.sr.price = Valued(parent=self.mainCont, setvalue=4.0)
        self.sr.quantity = Valued(parent=self.mainCont, setvalue=1000)
        self.sr.duration = Valued(parent=self.mainCont, setvalue=30)
        holder = Element(parent=self.mainCont)
        self.sr.rememberBuySettings = Valued(parent=holder, setvalue=False)
        Element(parent=self.mainCont, name='buttons')
        self.UpdateTotals()

    def TradeSimple(self, typeID, order=None, locationID=None, ignoreAdvanced=False, quantity=1):
        if not ignoreAdvanced:
            return self.LoadBuy_Detailed(typeID)
        self.mainCont.Flush()
        self.typeID = typeID
        self.sr = types.SimpleNamespace(stationID=60003760, isBuy=True, price=Valued(parent=self.mainCont, setvalue=6.0),
                                        quantity=Valued(parent=self.mainCont, setvalue=10))
        self.UpdateTotals()

    def UpdateTotals(self):
        self.totals += 1

    def Close(self):
        Element.Close(self)


ORIGINAL_LOAD = MarketActionWindow.LoadBuy_Detailed
module('eve.client.script.ui.shared.market.buyThisTypeWindow', MarketActionWindow=MarketActionWindow)

# ---- client services

calls = []


class Remote(object):
    def __getattr__(self, name):
        def method(payload):
            data = json.loads(payload)
            calls.append((name, data))
            key = name.replace('NpcSellers', '')
            if key == 'Quote':
                key = 'QuoteImmediate' if data.get('duration') == 0 else 'QuoteOrder'
            return json.dumps(fixtures[key])
        return method


class SM(object):
    def RemoteSvc(self, name):
        assert name == 'marketProxy', name
        return Remote()


registered = {}


class Registration(object):
    closed = False

    def close(self):
        self.closed = True
        return True


def register(mod_id, labels, opener, is_available=None, api_version=1):
    assert api_version == 1 and 'en' in labels
    registered[mod_id] = (opener, is_available, Registration())
    return registered[mod_id][2]


module('evejs_mod_menu', register=register)
module('__builtin__')
sys.modules['__builtin__'] = builtins
module('blue', pyos=types.SimpleNamespace(synchro=types.SimpleNamespace(SleepWallclock=lambda ms: None)))


def new(function, *args):
    # Run tasks at once, except the window's endless poll loop.
    cells = getattr(function, '__closure__', None) or ()
    for cell in cells:
        try:
            if getattr(cell.cell_contents, '__name__', '') == 'Poll':
                return None
        except ValueError:
            pass
    return function(*args)


module('uthread', new=new)

session = types.SimpleNamespace(charid=90000001, userid=1, regionid=10000002, stationid=60003760, languageID='EN')
builtins.cfg = types.SimpleNamespace(evelocations=types.SimpleNamespace(
    Get=lambda locationID: types.SimpleNamespace(name='Jita IV - Moon 4 - Caldari Navy Assembly Plant')))

printed = []
real_print = builtins.print


def capture(*args, **kwargs):
    text = ' '.join(str(a) for a in args)
    printed.append(text)
    real_print(*args, **kwargs)


builtins.print = capture


def check(condition, message):
    if not condition:
        errors.append(message)


def find(element, needle):
    return [text for text in element.texts() if needle in text]


namespace = {'__name__': 'evejs_menu_npc-market-sellers', 'sm': SM(), 'session': session}
exec(compile(open(MENU, 'rb').read(), MENU, 'exec'), namespace)

# Registration
check('npc-market-sellers' in registered, 'menu entry registered under the manifest ID')
opener, available, registration = registered['npc-market-sellers']
check(available(), 'entry is available for the logged-in character')

# Window: orders page
opener()
window = namespace['_nms_controller'].windowClass._open
check(window is not None and not window.destroyed, 'window opened')
check(find(window, 'Tritanium'), 'orders list shows item names')
check(find(window, '30.5%'), 'orders list shows the chance per check (bid at 96% of fair)')
check(find(window, 'below 70% of the fair price'), 'lowball order explained')
check(find(window, '420 units'), 'summary shows units delivered')
check(find(window, 'NPCs sold 420'), 'per-order delivered statistics shown')
check(find(window, 'No fair price is known'), 'reason shown for an order without a fair price')
check(any('Active' in t and 'next check in' in t for t in window.texts()), 'status line shows active and countdown')

# Activity page
window.SelectPage('activity')
check(find(window, '+300 units'), 'activity lists deliveries')
check(find(window, 'offline catch-up'), 'offline catch-up sales are marked')

# Settings page: change one value and save
window.SelectPage('settings')
check(find(window, 'Minutes between checks'), 'settings page lists fields')
editors = window._editors
check('tickIntervalMinutes' in editors and 'onlyTypeIDs' in editors, 'settings editors created')
editors['tickIntervalMinutes'][0].SetValue('5')
window.SelectPage('orders')
check(window._page == 'settings', 'unsaved edits block leaving the page once')
before = len(calls)
window._SaveClicked()
configure = [c for c in calls[before:] if c[0] == 'NpcSellersConfigure']
check(len(configure) == 1, 'save sends one Configure request')
if configure:
    check(configure[0][1]['values'] == {'tickIntervalMinutes': 5.0},
          'only the changed value is sent: %r' % (configure[0][1]['values'],))
    check(configure[0][1]['revision'] == fixtures['GetState']['revision'], 'save carries the revision it was based on')
check(find(window, 'Settings saved.'), 'save confirmation shown')
editors = window._editors
editors['chanceAtReference'][0].SetValue('abc')
window._SaveClicked()
check(find(window, 'is not a number'), 'bad number is reported, not sent')

# Run now
window.SelectPage('orders')
window.SelectPage('orders')
window._RunClicked()
check(find(window, 'Check done: 3 buy orders rolled, 1 deliveries'), 'run-now counts orders, not catch-up passes')
check(find(window, 'Replayed 12 catch-up checks'), 'run-now reports catch-up')
check(find(window, '2 winning rolls could not be filled'), 'run-now reports unfilled winning rolls')

# Buy window: advanced order
buy = MarketActionWindow()
buy.LoadBuy_Detailed(34)
strip_titles = find(buy.mainCont, 'fair price')
check(strip_titles, 'buy window shows the fair price strip: %r' % (buy.mainCont.texts(),))
check(find(buy.mainCont, 'Chance per check'), 'buy window shows the chance')
check(find(buy.mainCont, 'Bid 5.20 ISK or more'), 'buy window suggests a bid for the full chance')
names = [getattr(child, 'name', None) for child in buy.mainCont.children]
strip_index = [i for i, child in enumerate(buy.mainCont.children) if find(child, 'NPC sellers')]
holder_index = [i for i, child in enumerate(buy.mainCont.children) if buy.sr.rememberBuySettings in child.children]
check(strip_index and holder_index and strip_index[0] < holder_index[0], 'strip sits above the remember-settings row')
quotes = [c for c in calls if c[0] == 'NpcSellersQuote']
check(quotes and quotes[-1][1]['duration'] == 30 and quotes[-1][1]['typeID'] == 34, 'quote sent with the order snapshot')
count = len(quotes)
buy.sr.price.SetValue(4.5)
buy.UpdateTotals()
check(len([c for c in calls if c[0] == 'NpcSellersQuote']) == count + 1, 'editing the price asks for a new quote')
buy.UpdateTotals()
check(len([c for c in calls if c[0] == 'NpcSellersQuote']) == count + 1, 'an unchanged window does not ask again')

# Buy window: simple (immediate) buy
simple = MarketActionWindow()
simple.TradeSimple(34, ignoreAdvanced=True)
check(find(simple.mainCont, 'Immediate purchases'), 'simple buy explains NPC sellers fill placed orders')
simple.TradeSimple(34)
check(len([c for c in simple.mainCont.children if find(c, 'NPC sellers')]) == 1, 'one strip, not two, when simple opens advanced')
buy.Close()
check(not namespace['_nms_controller'].advisor.windows.get(buy), 'closing the buy window drops its state')

# Cleanup restores everything
namespace['cleanup']()
check(MarketActionWindow.LoadBuy_Detailed is ORIGINAL_LOAD, 'cleanup restores the buy window class')
check(registration.closed, 'cleanup closes the menu registration')
check(window.destroyed, 'cleanup closes the window')
check(not available(), 'entry unavailable after cleanup')

failures = [line for line in printed if line.startswith('NPC_MARKET_SELLERS:ERROR')]
check(not failures, 'no client errors logged: %r' % failures)

if errors:
    real_print('FAILED:\n  ' + '\n  '.join(errors))
    sys.exit(1)
real_print('client companion check passed')
