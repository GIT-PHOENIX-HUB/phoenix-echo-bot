/**
 * Phoenix Electric - which messages mean someone may be in danger
 *
 * ONE RULE SET, TWO COPIES. This file is the same, byte for byte, in phoenix-echo-bot
 * (src/danger-rules.js) and phoenix-electric-miniapp (miniapp/danger-rules.js). Change both
 * together. Tests in both repositories fail when they differ. It is a plain page script, so
 * the app can load it as it is. It must run on older phones: no lookbehind in patterns.
 *
 * THE DESIGN, in four rules:
 * 1. A DANGER SIGN is a word or pair of words people use about danger: smoke, fire, sparks,
 *    burning, a shock, leaking gas, carbon monoxide, a person hurt, water on something electrical,
 *    a line down. Every word is first put into one plain spelling, so "smoek" and "insendio" count.
 * 2. A NAMED THING is taken out first and is the only reading allowed to erase a sign: a product,
 *    street or surname that merely contains the word ("smoke detector", "Smoky Hill Rd",
 *    "Mrs Burns", "fire pit", "shocked at the price"). Each one is tied to the sign word itself
 *    and never reaches across a comma or full stop.
 * 3. A WAY OF TALKING ("last year we had a fire", "to prevent sparks", "never got shocked")
 *    can only lower a sign. If the message also names a thing or a person it happens to (a panel,
 *    the kitchen, my dad), it is still POSSIBLE danger. It is dropped only when the sign stands alone.
 * 4. TWO LEVELS. `certain`: a sign that nothing lowered. `possible`: a lowered sign with a thing
 *    beside it, or a weaker sign (a smell, a noise, heat, "is this dangerous?", a bare alarm).
 *    Certain gets the full 911 message and an urgent staff alert. Possible gets the 911 line
 *    first and a staff copy marked "please look". So doubt is cheap and `certain` stays clean.
 *
 * No list knows every word, so the app also shows a fixed 911 line that needs no match.
 */
(function () {
  'use strict';

  const OFFICE = '(720) 441-7499';
  const DANGER_LINE = 'In danger? Leave and call 911. / ¿En peligro? Salga y llame al 911.';
  const SAFETY_FIRST = '⚠️ Smoke, fire, sparks, a shock, a downed line, a gas smell or a carbon monoxide alarm? '
    + `Leave the area now and call 911 first. Once you are safe, call us at ${OFFICE}.\n\n`
    + '⚠️ ¿Humo, fuego, chispas, una descarga eléctrica, un cable caído, olor a gas o una alarma de monóxido? '
    + `Salga de ahí ahora y llame primero al 911. Cuando esté a salvo, llámenos al ${OFFICE}.`;
  // For possible danger: shown before the normal answer.
  const IF_NOW = 'If this is happening now and anyone may be in danger: leave and call 911 first. / '
    + 'Si esto está pasando ahora y alguien puede estar en peligro: salga y llame primero al 911.';

  // ── Step 1: one plain spelling ──

  // Words a misspelling may be turned into. Spanish is written without accents.
  const KNOWN = (
    'fire fires gas burn burns silbando silbido smoke smoking smoked smoky smokey flame flames burning burned burnt spark sparks sparking sparked arcing '
    + 'shock shocks shocked shocking electrocuted electrocution electrified zapped jolt tingling '
    + 'explode exploded exploding explosion explosions popped popping burst crackling sizzling fizzing hissing '
    + 'melt melted melting scorched scorching scorch glowing charred '
    + 'smell smells smelling smelled stinks odor rotten sulfur propane leak leaks leaking leaked '
    + 'carbon monoxide detector detectors alarm alarms beeping chirping blaring '
    + 'dizzy nauseous nausea headache headaches lightheaded vomiting fainted '
    + 'unconscious breathing bleeding collapsed ambulance ladder '
    + 'outlet outlets socket sockets receptacle breaker breakers panel transformer battery wire wires wiring cable cables '
    + 'fallen hanging downed exposed '
    + 'buzzing humming flood flooded flooding water dripping spraying underwater soaked overflowed ceiling fixture basement '
    + 'garage generator furnace heater plastic rubber electric electrical charger extension appliance plugged '
    + 'emergency '
    + 'llueve quemo queme ignited humo humeando humito fuego incendio incendios incendiando llamas lumbre quemado quemada quemados quemando quemazon '
    + 'chispa chispas chispazo chispazos chispeando chisporroteando chamuscado chamusquina '
    + 'exploto explotar explotando explosion estallo revento reventaron trono truena tronando tronido '
    + 'fuga huele olor monoxido carbono alarma alarmas detectores pitando sonando '
    + 'mareado mareada mareados nauseas desmayo desmayado desmayando desmayaron inconsciente respira respirando sangre sangrando '
    + 'escalera despierta reacciona mueve vomitando ambulancia auxilio ayuda atrapado '
    + 'corriente corrientazo descarga descargas toques electrocuto electrocutado electrocutando pegado '
    + 'derritio derretido derretida derritiendo caliente calientes hirviendo ardiendo zumbando zumba '
    + 'cayo caido caida caidos tirado tirados colgando poste '
    + 'agua goteando gotea inundo inundado inundada mojado mojados mojada mojadas '
    + 'enchufe enchufes contacto contactos tomacorriente apagador medidor caja panel lampara lamparas foco focos '
    + 'sotano cocina propano calentador generador garaje prendio encendio sirena emergencia luz cable '
    + 'detector'
  ).split(' ');

  // Short or odd spellings that looking alike does not find.
  const ALSO = {
    fire: 'fier fyre firee fore fure', fires: 'fiers', gas: 'gass gaz gaas gazz', smell: 'smel smeel', smells: 'smels smeels smellz',
    smoke: 'smok smoak smokee', smoker: 'smokr smoaker', shock: 'shok', shocked: 'shoked shokd shockd', shocking: 'shoking',
    leak: 'leek leeck', leaking: 'leeking', down: 'donw dwon', blew: 'bleww', boom: 'booom', bang: 'bagn', burning: 'buring burnin',
    carbon: 'carben carbin', monoxide: 'monoxid', house: 'hosue hause', fell: 'fel', hot: 'hott', sick: 'sik', dizzy: 'dizy dissy',
    wire: 'wier wyre', sparks: 'sprks', sparking: 'sprking', flashes: 'flashs', melted: 'meltd', water: 'watr wter waters', power: 'powr pwr',
    breathing: 'breething', smoking: 'smokng smokin', breaker: 'braker breker brakr', breakers: 'brakers brekers', gasping: 'gaspin',
    according: 'acording acordin acordingly', swapped: 'swaped', wrapped: 'wraped', burnt: 'brunt', alarm: 'alam alrm',
    'power line': 'powerlin powrline powerline', 'power lines': 'powerlines', 'breaker box': 'breakerbox brakerbox brekerbox',
    'live wire': 'livewire', 'fire place': 'fireplace firplace', 'fire pit': 'firepit', 'hot tub': 'hottub', 'blew up': 'blewup', 'power strip': 'powerstrip',
    'water heater': 'waterheater', 'smoke alarm': 'smokealarm', 'on fire': 'onfire',
    propane: 'propain propan', glass: 'glas', place: 'palce', ceiling: 'cieling ceilling cealing', tumbo: 'tunbo', oye: 'olle',
    roof: 'rouf ruf', wall: 'wal walll', hay: 'ay ahi', gases: 'gasses', humo: 'umo jumo', huele: 'uele guele juele wele', olor: 'holor',
    agua: 'awa aua', luz: 'lus lux', cayo: 'callo', cayeron: 'calleron', zing: 'zing zings zinged', running: 'runing runnin', answering: 'ansering anserin', generator: 'genny gennie jenny', hissing: 'sss ssss sssss', hielo: 'yelo', derretir: 'deretir', caliente: 'calientisima calientisimo calientito calientita', suppression: 'supression supresion', tubo: 'tuvo', cable: 'kable cavle cabel', llamas: 'yamas', calla: 'caya', llave: 'yabe llabe',
    toques: 'tokes', toque: 'toke tokazo toqazo tokeson toqueson', corriente: 'coriente korriente', dio: 'dyo'
  };

  // Real words that look like a danger word and are not one.
  const NOT_MISSPELLED = new Set((
    'able abriendo abusing atrasada atrasadas trapeando trapear according admitting aging agravado aguda aires airing alcance alianza alienate alienta '
    + 'aliento allen alliance aludiendo amas ambulances ambulancias ambulante ambulantes anadiendo apagada apagado '
    + 'apagadores aplicarse appalling applause appliances aprendio ardiente arising armados arming arriendo ascendio '
    + 'assessment atacado atencion atraido atrapada atrapados atrapar atrasado atrasados auxilios ayudan ayudar '
    + 'ayudas ayude ayudo bahamas bakery banging barbados barking barns barrage barred barring baseman basing batter '
    + 'batters beaming bearers bearing beater beating beavers bebiendo bedding begging behaving being betting bladder '
    + 'blame blames blaming blazing bleaching blending blessing blooded blowing boasting boating bocina boiling '
    + 'bombing booked booking boosting bracing brackets bragging braking breaches breaking breathes breeders breeding '
    + 'brewers brewing brokers budding bugging bullying buns buried burner burnett burros bursts burt burying bust '
    + 'busting buying cabe cabida cabron cada cagando caia caidas caiga caigo cairo caldo calentando calentar calida '
    + 'calido calidos calienta caliphate calves camaras camas campanas capped cared carente cargados cargando carles '
    + 'carson carton cartoon cater cattle cave caves ceilings cells chaired chanel changer changing channel charge '
    + 'charged chargers charges charmed charter chased chatted chatter cheater cheered chiapas chipping choked '
    + 'choking chopped chopping choques churning citando cliente clientes clients coaching cobrando cocinar cocinas '
    + 'coherente colgada colgado colgados colina collapse collapses colocando comando comente comience commando '
    + 'committing commuting compacto conducto conductos conecto conocido consciente conscious consiente contact '
    + 'contacta contactado contactar contacte contacted contacts contado contados contagio contamos contando contarlo '
    + 'contarnos contarte contento contentos contesto contexto contextos contract contractor contractors contracts '
    + 'contrato contratos cooked cooking coping corriendo corrientes cortando corvette cosita costando coste crackers '
    + 'cracking crafting crashing craving crawling creados creating crippling cuida cuido cumbre cumming cycling '
    + 'damas dangling dared dawned debatiendo debiendo defecto defectos demando derrotado descansa descarada '
    + 'descarado descargado descargar descargo descaro descarta descartar descartes descarto descendio desearia '
    + 'desierto despertar desperte desperto despiertan despierte despierten despierto despiertos destacado destacando '
    + 'destacaron detallado detecta detectar detected detection detectives detecto detects detencion detenida '
    + 'detenido detesto detractores dipping director directores directors dirigiendo disparos docked docking doping '
    + 'downer downey dreamers dreaming drilling driving dropping drowned eager easter eaten eater eaters eclectic '
    + 'elastic elector electores electors electrica electrically electricas electrico electricos electro electron '
    + 'electronic emergence emergencias emergencies emergent emergente emitiendo emitting employed employing encarga '
    + 'encender encendida encendido ensenado enserio entendi entendia entendido entendio enter escalada escalar '
    + 'escaleras esperando estado estalla ester evento excepcion excluded excluding exclusion exencion expanded '
    + 'expanding expansion expansions explicando explicar explodes exploited exploiting explora exploracion '
    + 'explorando explorar explore explored explorer explores exploring explosiones explosiva explosive explosives '
    + 'explosivo explosivos explota explotacion explotado explotados explotan explote exportar expose exposes '
    + 'exposing expresion expression expressions expulsion extendio extensiones extensions extensive extenso extensos '
    + 'extincion extorsion fable facing fallan fallon fame farage fared fares fatter faye fibres files filing filling '
    + 'filmando fines fired firing firmes firms fishes fishing fitting fives fixes fixing fixtures flake flakes flare '
    + 'flares flaring flashes flooring flowed flowing focus folded folding foros forros fotos fracking frame frames '
    + 'freaking frees fries fuegos fuero fumando fundada fundado furnaces gable garages garbage generada generadas '
    + 'generado generadores generados generando generar generaron generate generated generates generation generators '
    + 'giggling glaring golpeando gota gotcha gotta gotten grappling gripping growing habiendo hable hables haciendo '
    + 'hallada hamas handing harassing harding harming hater header healer heated heaters heather heiress hernando '
    + 'hester hiding hiking hires hiring hispanos hitting hooked hooking hoped hoping hopped hopping housing hugging '
    + 'hurst icing ignite igniter imbalance imitando incentivo incentivos ingenio inhaling inning intacto intencion '
    + 'inventaron issuing jamas jared jodiendo joked jokes joking juego kale keeping kiddo kissing lacked lacking '
    + 'lacks ladders laden ladera lager lakhs lame lampard lander larger laser later latter layer leader leading '
    + 'leads leafs leaky leaned leaning leans leaping leaps leas leased leasing leaving legado levantaron lider '
    + 'limitando limiting llama llaman llamar llames llegado lleve lloviendo loader locked lockheed locking locos '
    + 'looked looking luego lumber malvados mamas mapped marcada marcadas marcado marcador marcados marchado maridos '
    + 'marking marred mater matter mediador medido meeting melter mercados merecido ming mirado mires missing mito '
    + 'mixture mocked mocking mocos morada morado moviendo mueble muelle muere mueva mueven muevo naciente nagging '
    + 'negado notando nueve obtencion orientado oriente oriented outset overflow overlooked owned paciente pacientes '
    + 'pagado pagados painted pane panels panes papel parados paraje pared pariente parientes park parked parking '
    + 'parks partiendo parting paste patel pavel pavement peaked peaking peaks pecado pegada pegados pegando pelado '
    + 'perdiendo permitiendo pesado peste photos pidiendo pintando piping pisando pissing placement plastica plastico '
    + 'plastics playing plucked plunged pocket pockets pocos poked poking polled polling poniente ponte pope popes '
    + 'porte pose posed posee posing posse post posta postea posted poster postes postre posts praying preachers '
    + 'preaching predio prendido presentaron probando propone propped pudiendo qaeda quedado quedando quejando '
    + 'quemaron quesada quitando racing railing ramas ranging raped rattling reaccion reaccionan reaccionar '
    + 'reacciones reacciono reaching reaction reactions readers reading rearing recarga redaccion relaciona reliance '
    + 'repetida repetido repitiendo respetable respetando respirar respiro retencion revelaron reventar ringing '
    + 'ripping rising river robando robber roben rocked rocket rockets rocking rodando rogando rolando ronaldo rooted '
    + 'rosen rover rubbed ruben rudder ruego ruler runner sabiendo sable sacked saeed sagrado sailing salient '
    + 'saliente saltando salvado salvando samba sangrado saved scaring scarring score scored scoring scorn scotch '
    + 'scouting scraping scrapping screeching scrolling sealing searching seater seizing selector selling sells '
    + 'serena settling shaking shaped shared shatter shocker shook shooting shopping shoved shoving showed showing '
    + 'sibling silvio sing singh singing sinks siren sirenas sirens sirviendo sizing slapped slaying slowing smacked '
    + 'smelly smes smiling smoker smokes smoothing snapped sneakers snoring soaking soared soaring solano sonado '
    + 'sonriente sorting spacing spamming spank spanking spanning spar spare spared spares sparkling sparring '
    + 'spawning speakers speaking sped speed spelled spelling spells spilling splashing spoke spooked spooky sporting '
    + 'sprawling spreading stacked stacking stalking stalling staring stark starring starting starving staying sticks '
    + 'stinging stings stink stinky stocked stocking stoke stoked stokes storing storming strolling suba subconscious '
    + 'subiendo sulphur suma sumando swapped swaying swelled swelling swells table tables tackling tainted takes '
    + 'taped tapped tarado tension theater tirada tirador tiramos tirando tirano tiranos tires tiring tocando tocas '
    + 'toes token tokens tomando tomes tones tonnes tono topped topping toque toquen tornado torno torrente torres '
    + 'trackers tracking trailing transform transforma transforman transformar transformed transformers transformo '
    + 'transforms transporter tratado tratando trazado treating tripping tron tronco tronos trozo trueno tumba turned '
    + 'turning turns uber unconsciously underrated undertaker using vader valiente valientes vaping variados vetting '
    + 'visitando visiting viviendo voicing volando votando voten wafer wager waiter waller walter wares warring '
    + 'washer waters watery weeping whining whipping whites whiting whooping whopping whores willing wines winning '
    + 'wipes wiping wired wirings wishes wishing wives yamaha zuma'
  ).split(' '));

  const plain = (text) => text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

  /** How a word sounds, close enough: b and v, s and z, k and qu, ll and y, and a silent h are the same. */
  function sound(word) {
    return word
      .replace(/ph/g, 'f').replace(/ch/g, '%').replace(/sh/g, '$').replace(/th/g, '@').replace(/h/g, '')
      .replace(/v/g, 'b').replace(/ll/g, 'y').replace(/qu/g, 'k').replace(/c([ei])/g, 's$1').replace(/[cq]/g, 'k').replace(/z/g, 's')
      .replace(/(.)\1+/g, '$1');
  }

  /** How many letters must be added, dropped, changed or swapped to turn `a` into `b`. Stops above `most`. */
  function distance(a, b, most) {
    if (Math.abs(a.length - b.length) > most) return most + 1;
    let before = [];
    let last = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i += 1) {
      const row = [i];
      let least = i;
      for (let j = 1; j <= b.length; j += 1) {
        const change = a[i - 1] === b[j - 1] ? 0 : 1;
        let cost = Math.min(last[j] + 1, row[j - 1] + 1, last[j - 1] + change);
        if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) cost = Math.min(cost, before[j - 2] + 1);
        row.push(cost);
        least = Math.min(least, cost);
      }
      if (least > most) return most + 1;
      before = last;
      last = row;
    }
    return last[b.length];
  }

  const spelled = new Map();
  const sounds = new Map();
  for (const word of KNOWN) {
    spelled.set(word, word);
    if (!sounds.has(sound(word))) sounds.set(sound(word), word);
  }
  for (const [word, others] of Object.entries(ALSO)) for (const other of others.split(' ')) spelled.set(other, word);
  const targets = [...sounds].filter(([key]) => key.length >= 5);


  function correct(word) {
    if (NOT_MISSPELLED.has(word)) return word;
    const key = sound(word);
    if (word.length >= 3 && sounds.has(key)) return sounds.get(key);
    if (key.length < 4) return word;
    let best = { score: Infinity, meant: word };
    for (const [target, meant] of targets) {
      // Short words get one wrong letter, long ones two.
      const most = target.length >= 8 && key.length >= 7 ? 2 : 1;
      const far = distance(key, target, most);
      if (far > most) continue;
      // Between two that sound as near, take the one spelled nearer.
      const score = far * 100 + distance(word, meant, 9);
      if (score < best.score) best = { score, meant };
    }
    return best.meant;
  }

  // A message is read up to this many letters: the first part, and the end. The check is the
  // slow part of answering, so nobody may make it long. Chat apps send far less than this.
  const MOST_LETTERS = 6000;
  const LAST_LETTERS = 1000;
  const MOST_TRIES = 1500;

  // A name written with capitals in the middle of a sentence: "Ash Burns", "Tom Sparks called".
  const SURNAMES = 'Burns|Burn|Sparks|Spark|Blaze|Flood|Flames|Flame|Fuego|Humo|Llamas|Shock|Rayo|Chispa|Lumbre';
  const INTRODUCED = new RegExp(`\\b((?:[Ii]t'?s|[Tt]his is|I'?m|I am|[Ss]oy|[Hh]abla|[Dd]e parte de|[Ll]e escribe|[Ll]e habla) [A-ZÁÉÍÓÚÑ][a-záéíóúñ]+) (?:${SURNAMES})\\b`, 'g');
  const BETWEEN_COMMAS = new RegExp(`(,\\s*[A-Z][a-z]+) (?:${SURNAMES})(\\s*,)`, 'g');
  const SIGNED = new RegExp(`([\\n.,!?-]\\s*[A-Z][a-z]+) (?:${SURNAMES})(\\.?\\s*)$`);

  // Two words typed as one: "smokefrom", "fireinthe".
  const STUCK = /^(smoke|fire|sparks|flames|shock|humo|fuego|chispas)(from|in|inthe|on|onthe|at|coming|out|behind|inside|under|everywhere|del|en|enla|enel|sale)$/;

  /**
   * One plain spelling. Where a sentence or clause ends there is a " | ", so that a named
   * thing can never be made out of the end of one sentence and the start of the next.
   */
  function normalize(value) {
    let text = String(value === null || value === undefined ? '' : value);
    if (text.length > MOST_LETTERS) text = `${text.slice(0, MOST_LETTERS - LAST_LETTERS)} . ${text.slice(-LAST_LETTERS)}`;
    text = text.replace(/\bSocorro (?=[A-ZÁÉÍÓÚÑ][a-záéíóúñ])/g, 'surname ').replace(INTRODUCED, '$1 surname').replace(BETWEEN_COMMAS, '$1 surname$2').replace(SIGNED, '$1 surname$2');
    const seen = new Map();
    const words = plain(text).replace(/['’`´]/g, '')
      .replace(/\b(mr|mrs|ms|dr|sr|sra|srta|st|ave|rd|blvd|dr|ln|ct)\./g, '$1 ')
      .replace(/(\d)[.,:](\d)/g, '$1$2')
      .replace(/[.!?;:,()\n\r"“”¡¿…—–|]+/g, ' | ')
      .replace(/[^a-z0-9|]+/g, ' ').trim().split(' ').map((raw) => {
        const word = raw.replace(/([a-z])\1{2,}/g, '$1$1').replace(STUCK, '$1 $2');
        if (spelled.has(word)) return spelled.get(word);
        if (!seen.has(word)) seen.set(word, seen.size < MOST_TRIES && !/\d/.test(word) ? correct(word) : word);
        return seen.get(word);
      });
    return ` ${words.join(' ')} `;
  }
  const unmarked = (text) => text.replace(/ \|(?= )/g, '').replace(/ {2,}/g, ' ');


  // ── Building blocks for the patterns ──
  const any = (words) => `(?:${words.trim().replace(/\s+/g, '|').replace(/_/g, ' ')})`;
  const one = (words) => new RegExp(` ${words} `);
  /** `a`, then `b`, with at most `gap` words between. */
  const then = (a, b, gap) => new RegExp(` ${a}(?: [^ ]+){0,${gap}} ${b} `);
  /** `a` and `b` in either order. */
  const both = (a, b, gap) => new RegExp(`${then(a, b, gap).source}|${then(b, a, gap).source}`);

  const EQUIPMENT = any(`
    outlets? sockets? receptacles? plugs? plugged switch(?:es)? dimmer panels? breakers? fuses? fuse_box box meter wires? wiring cables? cords?
    chargers? lights? lamps? bulbs? fixtures? fan transformers? extension power_strip power electric electrical electricity junction disconnect
    battery batteries inverter hoverboard appliance dryer dishwasher microwave stove fridge refrigerator washer
    enchufes? contactos? multicontactos? tomacorrientes? tomas? centro_de_carga pastillas? apagador(?:es)? interruptor(?:es)? tableros? caja cajas medidor brekera fusibles? focos? bombillas? bombillos?
    lamparas? cordon multiple regleta transformador luz luces clavija extensiones ventilador abanico bateria cargador electric[oa]s? electricidad corriente conectad[oa] enchufad[oa] secadora estufa lavadora`);
  const LINE = any('wires? cables? lines? power_lines? drop conductors? lineas? alambres?');
  const PEOPLE = any(`he she hes shes i im someone somebody dad mom mother father husband wife son daughter kid kids child baby brother sister friend uncle aunt
    neighbor worker coworker electrician guy man woman person dog cat grandma grandpa grandmother grandfather tenant roommate
    papa mama esposo esposa hijo hija nino nina ninos bebe hermano hermana amigo amiga tio tia vecino vecina trabajador senor senora hombre mujer abuelo abuela
    primo prima perro companero instalador electricista muchacho alguien`);

  // ── What a sign happens to ──
  const PLACE = any(`house home apartment condo building office shop store restaurant barn shed trailer rv camper cabin kitchen bathroom bedroom room attic basement garage crawlspace
    closet hallway laundry porch patio deck yard backyard roof wall walls ceiling floor
    casa hogar departamento apartamento edificio oficina tienda local negocio cocina bano cuarto recamara sala atico sotano garaje cochera patio techo pared paredes piso`);
  const SOMEONE = any(`dad mom mother father husband wife son daughter kid kids child children baby toddler brother sister friend uncle aunt cousin neighbor neighbors worker coworker
    electrician guy man woman lady boy girl person dog cat grandma grandpa grandmother grandfather tenant tenants roommate employee helper
    papa mama esposo esposa hijo hija hijos nino nina ninos bebe hermano hermana amigo amiga tio tia vecino vecina trabajador senor senora hombre mujer abuelo abuela
    primo prima perro gato companero empleado muchacho alguien`);
  const THING = new RegExp(` (?:${EQUIPMENT}|${PLACE}|${SOMEONE}|${LINE}|generators?|furnace|heaters?|boiler|stove|oven|grill|car|truck|tree|poles?|pool|tub|ev|tesla|unit|ac|conduit|gas|propane|generador|calentador|estufa|horno|carro|arbol|postes?|alberca|tina) `);
  // ── Rule 1: danger signs ──
  const ALARM = any(`detectors? detectores alarms? alarmas? sensors? sensores monoxide monoxido sirena aparato aparatito`);
  const BATTERY_CHIRP = /(?: low battery | bateria baja | pila baja | la pila | las pilas | baja (?:de )?bateria | dead battery | new batter(?:y|ies) | swap the batter| change the batter| cambiar(?:le)? la bateria| once a minute| one chirp )/;
  // Checked before anything at all is taken out.
  const FIRST = [
    new RegExp(` ${any('co monoxide monoxido detector alarm alarma monitor kidde nest first_alert aparatito aparato')} (?:[^ ]+ ){0,5}(?:says?|reads?|reading|reeding|shows?|showing|at|dice|marca|marcando) (?:[^ ]+ )?\\d{2,} `),
    then(any('hit cut broke drilled punctured nicked ruptured struck severed pegaron pegamos golpearon rompi rompio rompimos rompieron perforo pego golpeo cortaron'), any('gas_line gas_pipe gas_main propane_line gas_meter linea_de_gas linea_del_gas tuberia_de_gas tuberia_del_gas tubo_de_gas tubo_del_gas'), 5),
    then(any('fireplace fire_place stove range dryer grill water_heater generator estufa calentador'), any('leaking_gas smoking sparking exploded tirando_gas'), 2),
    then(any('stuck put pushed jammed poked sticking metio meti mete metiendo'), any('in_the_outlet in_the_socket in_an_outlet in_a_socket into_the_outlet into_the_socket in_the_plug en_el_enchufe en_el_contacto al_enchufe en_el_tomacorriente en_un_enchufe'), 6),
    then(any('fork knife key keys screwdriver paperclip paper_clip hairpin bobby_pin tweezers scissors nail coin penny tenedor cuchillo llaves? desarmador destornillador pasador clavo moneda'), any('outlets? sockets? toaster receptacle plug enchufe contacto tomacorriente tostador'), 6),
    / \d+ ?ppm | ppm (?:of |de |is |at )?\d{2,} /,
    both(any('co co2 carbon monoxide monoxido gas'), `(?:alarms?|detectors?|alarmas?|detector(?:es)?|monitor) (?:[a-z]+ ){0,4}${any('beeping beeps beep chirping chirps pitando pita sonando')}`, 3)
  ];  const ALARM_WORD = one(ALARM);
  const TOGETHER = [
    // An alarm that is sounding. One to buy or fit is not.
    both(ALARM, any(`going_off goin_off goes_off went_off went_of goin_of going_of sounding ringing blaring blares screaming reading reads reeding_\\d+ shows showing
      wont_stop wont_shut wont_quit keeps_going doesnt_stop not_stopping tripped triggered
      suena sonando sono sonar no_se_calla no_se_calya no_para no_deja marca marcando activo disparo`), 6),
    // A smell, and what it smells of.
    both(any('smells? smelly smelling smelled stinks? stinking odor odors stench whiff fumes reeks? huele huelo huelen oliendo olor olores olia oler percibo tufo peste apesta apestan hiede'),
      any(`burn(?:s|t|ed|ing)? fire smoke smoky melt(?:ed|ing|s)? plastic rubber hair wires? wiring electrical electric acrid chemical ozone fish fishy hot scorched singed
        gas guess propane burner unlit cooking rotten eggs? sulfur sulphur skunk mercaptan struck_match matches gunpowder bad strong weird funny strange awful toxic
        quemad[oa]s? quemazon quemando quemandose chamuscado chamusquina derretid[oa] plastico hule goma cables? humo gas propano podrid[oa]s? huevos? azufre raro feo fuerte fortisimo extrano`), 6),
    // Gas getting out.
    both(any('gas propane propano tuberia tank tanque'), any(`leak leaks leaking leaked escaping hiss hissing whistling whistles frost fugando blowing_out
      fuga fugas escape escapando escapa saliendo se_sale se_salio left_on is_on_and tirando silbando silbido chifla chiflando rompio rrompio rronpio chillido`), 6),
    then(any('hit cut broke drilled punctured nicked ruptured struck'), any('gas propane'), 4),
    then(any('llave hornilla perilla estufa gas'), 'abiert[oa]s?', 4),
    then('abiert[oa]s?', any('llave gas hornilla'), 3),
    then('sale[n]?', 'gas', 1),
    one(any('left_the_gas_on gas_was_left_on gas_is_on evacuate evacuated evacuating evacuar evacuen evacuaron')),
    // Carbon monoxide: people feel ill, or an engine or grill runs indoors.
    one(any(`dizzy nauseous nauseated lightheaded light_headed woozy fainted fainting passed_out passing_out feel_faint
      maread[oa]s? mareos? nauseas desmayo desmaya desmayad[oa]s? desmayando desmayaron desvanecio`)),
    both(any(`headaches? head_is_pounding sick ill weird throwing_up threw_up flu fell_asleep acting_drunk vomiting vomited sleepy drowsy confused slurring vomitando vomito dolor_de_cabeza duele_la_cabeza duele_mucho_la_cabeza zumba_los_oidos sueno enferm[oa]s? somnolient[oa]s?`),
      any(`furnace heater boiler heating generator fumes exhaust detector alarm carbon monoxide everyone everybody we_all gas garage truck engine
        calentador calefaccion caldera generador detector alarma monoxido todos`), 14),
    both(any('generator generador planta_de_luz planta car_running engine_running motor_running exhaust carro_prendido charcoal grill barbecue bbq carbon_grill asador anafre brasero carbon'),
      any(`inside indoors in_the_garage in_my_garage in_our_garage in_the_basement in_the_house in_my_house in_the_kitchen in_the_living
        adentro dentro into_the_house into_our_house en_el_garaje en_mi_garaje en_el_garage en_la_cochera en_el_sotano en_la_casa en_la_sala en_la_cocina`), 4),
    // Someone is hurt.
    one(any(`unconscious unresponsive not_breathing isnt_breathing cant_breath cant_breathing cant_breathe cannot_breathe stopped_breathing barely_breathing gasping not_moving isnt_moving
      cant_move cannot_move not_responding wont_respond not_respondng wont_wake wont_wake_up not_waking not_wakin wont_answer wont_anser not_answering_us bleeding bleeds bled seizure
      blood bloody no_pulse heart_stopped knocked_out knocked_unconscious collapsed collapse crushed choking paramedics? to_the_hospital needs_a_doctor need_a_doctor hit_his_head hit_her_head hit_my_head
      trapped atrapad[oa]s? heart_is_(?:beating|skipping|racing|pounding) heart_beating heart_skipping late_raro corazon_raro cant_feel_my cant_feel_his cant_see (?:is|hes|shes)_dying limp lips_are_blue turned_blue turning_blue thrown_back threw_(?:him|her|me)_back got_thrown and_dropped just_dropped
      ambulance heart_attack electrocut(?:e|ed|ion|ing) burned_(?:my|his|her)_[a-z]+
      inconsciente no_respira no_esta_respirando no_puede_respirar no_reacciona no_responde no_despierta no_se_levanta no_contesta_y no_me_contesta ya_no_habla ya_no_responde no_se_mueve no_se_muebe no_puede_mover no_puede_moverse
      sangre sangrando sangra sangrado ambulancia desangr[a-z]+ convulsion(?:es|ando)? infarto al_hospital un_doctor golpeo_la_cabeza pego_en_la_cabeza sin_pulso no_puede_ver no_puedo_respirar no_siento electrocut(?:o|ado|ada|ando|aron)
      me_queme se_quemo_la_mano se_quemo_el_brazo muriendo se_muere auxilio socorro`)),
    then(any('fell falling fallen dropped cayo caido tiro'), any('in_the_tub into_the_tub in_the_bathtub into_the_bathtub in_the_pool into_the_pool in_the_sink into_the_sink in_the_water into_the_water in_the_bath a_la_tina en_la_tina a_la_alberca en_la_alberca al_agua en_el_agua a_la_piscina en_la_piscina al_fregadero'), 3),
    then(any('fell falling fallen slipped cayo caido resbalo knocked thrown'), any('ladder roof scaffold scaffolding attic pole stairs escalera techo andamio poste azotea'), 5),
    then(any('cayo golpeo pego'), any('encima cabeza'), 5),
    both(any('fell landed crashed came_down dropped'), any('on_my_head on_his_head on_her_head moms_head dads_head on_top_of'), 5),
    then(PEOPLE, any('collapsed got_hurt is_hurt was_hurt got_burned was_burned got_electrocuted injured is_trapped is_stuck pinned herido herida lastimado lastimada atrapado atrapada shocked'), 4),
    both(any('burned burnt burns quemo queme quemaron blistered peeling blisters quemadura quemaduras ampollas'), any('skin hand hands arm face eyes fingers piel mano manos brazo cara dedos ojos'), 6),
    then(any('pegad[oa] stuck'), any('al_cable a_los_cables a_la_corriente a_la_caja to_the_wire to_the_panel to_a_wire al_panel'), 5),
    // A shock, in the ways people say it.
    both(any('jolt jolts jolted buzz_up bites_you bit_me bites hand_buzz arm_buzz fingers_buzz zap zaps zapped tingle tingles tingling tingly numb threw_him threw_her threw_me knocked_me knocked_him tumbo num brinca_el_brazo brinca_la_mano durmio_la_mano durmio_el_brazo adormece adormecio hormigueo cosquilleo'),
      `(?:${EQUIPMENT}|${any('handle faucet fawcet shower touch touched sink metal pool tub water')})`, 12),
    one(any('is_live are_live its_live electrified energized_water estan_electrificad[oa]s? esta_electrificad[oa] electrificad[oa]')),
    then(any(`da dan dio dieron dando daba recibi recibio agarro me_da nos_da pega pego pegando paso pasa pasando mando tiro senti sintio soltando`),
      any('toques? toquecitos? tocazo corrientazos? descargas? calambres? corriente choque chicotazo'), 3),
    both('(?:volts?|1[12]0|2[2-4]0|480)', any('across_both_hands across_my through_my my_hand my_hands my_arm my_chest his_hand his_arm her_hand por_la_mano por_el_brazo en_la_mano'), 4),
    one(any('chest_(?:feels|hurts|pain) heart_is_racing power_lien')),
    then(any('grabbed touched stepped leaned'), any('live hot_wire yelped screamed fell_over jumped_back fell_down passed_out'), 7),
    then(any('yelped screamed fell_over fell_down jumped_back'), any('touched stepped leaned grabbed'), 5),
    one(any('man_down keeps_flaring flaring_up flared_up flare_up')),
    // Something blew.
    one(any(`blew_up blown_up blowing_up blows_up just_blew went_boom went_bang loud_boom loud_bang loud_pop big_bang big_boom huge_bang boom goes_boom went_pop kaboom
      bagn exploto estallo estallaron reventaron volo_la_tapa salio_volando como_una_bomba como_(?:un_)?(?:balazo|disparo|cohete|petardo) like_a_(?:gunshot|gun|bomb|firecracker|shotgun|cannon|grenade) sounded_like_a_gunshot tronido tronidos tronazo explotando`)),
    then(any('blew blown'), any('off open apart out_of everywhere'), 6),
    both(any('blew bang popped popping burst bursting trono truena tronando revento reventado estallo flashed'),
      any(`panel panels breaker breakers box transformer meter outlet socket switch bulb light fixture battery wall charger face basement
        panel breaker caja transformador medidor enchufe contacto apagador foco lampara bateria luz cable trasformador`), 8),
    // Sparks and arcs in other words.
    one(any(`crackling crackles crackle sizzling sizzle sizzles fizzing fizzin fizzling fizzled arcing arced crackin
      haze hazy foggy blue_flash blue_flashes bright_flash(?:es)? flashing_blue flashes_behind flashes_of flashes lucecitas lucesitas welding flecks fourth_of_july fireworks pop_pop blue_light_in_the flashes_in flash_from haciendo_arcos? hace_arcos? fritura friendo como_que_frie sounds_like_frying frying_(?:noise|sound) sound_of_frying destellos? arcos_azules arco_electrico fogonazos? relampagueo chispea chispeo chicharreando chisporrote[a-z]+`)),
    // Too hot, glowing, or changing colour.
    both(any('glowing glow glows red_hot al_rojo al_rrojo rojo_vivo punto_rojo'),
      any('wire wires wall breaker breakers outlet outlets socket receptacle panel plug coil cord ceiling attic meter base lug lugs bar strip siding medidor pared techo enchufe cable cables contacto breaker caja apagador vivo'), 5),
    both(any('hot warm swelling swollen bulging hinchada overheating overheated overheats bubbling caliente calientes hirviendo ardiendo arde me_quema quema_al sobrecalentado calentando calienta'),
      any(`outlet outlets socket receptacle panel breaker breakers breaker_box plug switch cord wire wires wall dimmer charger battery bateria cover plate box fuse_box
        enchufe enchufes contacto contactos tomacorriente apagador panel caja cable cables pared extension breaker breakers clavija interruptor`), 7),
    both(any(`turned_brown turned_black turning_black turning_brown is_black went_black gone_black went_soft blackened discolored burn_marks? scorch_marks? black_marks? puso_negr[oa] quedo_negr[oa] esta_negr[oa]
      puso_cafe poniendo_cafe poniendo_negr[oa] hizo_bland[a-z]+ quedo_todo_negro mancha_negra`),
      any('outlets? sockets? plugs? receptacle switch panel cord breaker wall ceiling siding counter trim wood joists? studs? enchufes? contactos? apagador tomacorriente alrededor pared techo extension cable'), 9),
    both(any('hissing hiss hisses siseo silbido smoldering smouldering smolder puddle'), EQUIPMENT, 10),
    then('makes?', 'fireworks', 1),
    both(any('buzzing buzz buzzes humming hums hum vibrating growls? growling droning drones purring chatter wasps? zumba zumbando zumbido zumban ronronea ronroneando ronquido abejas'),
      any('loud loudly really_loud hot warm louder beehive bees hornets fuerte panal caliente calientes tibi[oa] smoke outside_the roofline agua water roof meter medidor heat shimmering calor caloron quema steam fogged climbing cant_keep_my_(?:finger|hand) no_se_puede_tocar too_hot'), 14),
    // Cables down or in reach.
    then(any('down downed fallen dangling exposed bare frayed snapped severed'), `(?:${any('power electric electrical utility service live overhead')} )?${LINE}`, 1),
    both(LINE, any(`downed fell fallen hanging hangs dangling dangles draped sagging came_loose came_down came_off snapped snapping ripped riped torn frayed whipping
      on_the_ground on_the_grond on_my_roof on_the_road on_the_sidewalk on_my_car on_my_truck on_the_fence touching layin laying lying brushing dug_up on_top_of_(?:my|the|our|a) across_(?:my|the|our)
      tumbo derribo jalo (?:sobre|encima_de)_(?:mi|el|la|un|una|nuestro|nuestra) caid[oa]s? cayo cayeron tirad[oa]s? colgando tocando cuelga cuelgan colgad[oa]s? kolgando arranco arrancad[oa] en_el_suelo en_el_piso en_el_pasto en_el_zacate en_el_patio en_la_calle en_la_banqueta on_the_grass on_the_lawn in_the_yard in_my_yard in_the_street on_the_driveway in_the_driveway zafo zafaron solto reventad[oa] pelad[oa]s? expuest[oa]s? brincando afuera de_fuera`), 10),
    then(LINE, any('is_down are_down down_in down_on down_across down_at down_by down_near down_outside down_after down_behind went_down down_and is_exposed'), 3),
    new RegExp(` ${LINE}(?: [^ ]+){0,2} down $`),
    both(any('hit sliced nicked severed struck dug corto cortaron rompio rompieron pego excavadora excavator backhoe'), any('buried underground enterrad[oa] subterrane[oa]'), 5),
    then(any('hit struck cut dug_up knocked_down crashed_into choco tumbo arranco'), any('power_line power_lines power_pole utility_pole electric_line electrical_line electric_pole buried_line underground_line poste telephone_pole'), 5),
    // Water and electricity.
    both(any(`leak leaks leaking leaked leeked dripping drips dripped flood floods flooded flooding floded spraying sprayin sprays pouring gushing underwater under_water under_watr wet soaked pond floating inches_(?:of|in|deep) rising is_under are_under wade fell_into fish_tank aquarium pecera running_into burst_pipe pipe_burst hose_let_go overflowed overflowing
      burst brust spilled spilt splashed derramo derramaron tiraron_agua eche_agua echaron_agua moisture condensation damp standing_in_water water_everywhere water_all_over agua_alrededor (?:centimetros|pulgadas|charco)_de_agua standing_water sitting_in_water filling_up_with water_in water_on water_inside water_into water_behind water_through water_coming water_running water_dripping water_got water_is full_of_water
      inches_of_water in_the_water in_water rain_is_getting rain_getting rain_in rain_coming rain_water with_water submerged siting_in_it sitting_in_it water_up_to agua_hasta
      gotea goteando gotera goteras inundo inundad[oa]s? inundando mojad[oa]s? mojo mojaron entrando_agua entra_agua mete_agua cae_agua cayendo_agua cayo_agua escurre escurriendo chorrea chorreando
      bajo_el_agua debajo_del_agua en_el_agua agua_en agua_al agua_por agua_adentro agua_dentro lleno_de_agua llena_de_agua agua_a charco agua_cae agua_cayendo agua_esta agua_sale agua_sobre agua_llega agua_ya de_agua el_agua desbordo desbordando sumergid[oa]s? revento_un_tubo rompio_un_tubo tubo_roto`),
      EQUIPMENT, 12),
    then(any('llueve lloviendo raining rains'), any('adentro dentro in_the inside into_the'), 1),
    then(any('cant couldnt no'), any('put_it_out put_out_the_fire extinguish apagar_el_fuego lo_podemos_apagar la_podemos_apagar lo_puedo_apagar la_puedo_apagar se_apaga_el_fuego'), 3),
    // Saying so.
    one(any('call_911 called_911 need_911 dial_911 llam[a-z]+_al_911 el_911')),
    then(any('this_is its is have real medical'), 'an? (?:real |huge |big |serious |medical )?emergency', 0),
    then(any('es tengo tenemos hay'), '(?:una )?emergencia', 0),
    /^ (?:please |por favor |plz )?(?:help|ayuda|ayudenme|ayudeme|auxilio|socorro|emergency|emergencia|sos|911|urgente)(?: (?:me|us|please|now|plz|por|favor|ya|help|ayuda))* $/
  ];
  // More that is certain: families the first lists did not know.
  const INDOORS = any(`inside indoors in_(?:the_|my_|our_|a_|his_|her_|their_)?(?:[a-z]+_)?(?:garage|basement|house|kitchen|living|shed|mudroom|porch|hall|barn|trailer|rv|camper|cabin|tent|room|crawlspace|home|apartment|closet|hallway|bedroom|shop) into_(?:the|my|our)_house
    adentro dentro en_(?:el_|la_|mi_)?(?:garaje|garage|cochera|sotano|casa|sala|cocina|cuarto|bano)`);
  const THIRD = any(`he she hes shes someone somebody dad mom mother father husband wife son daughter kid kids child baby brother sister friend uncle aunt neighbor worker coworker electrician guy man woman
    grandma grandpa grandmother grandfather tenant roommate dog cat horse goat cow calf puppy perro perrito gato caballo vaca chivo papa mama esposo esposa hijo hija nino nina bebe hermano hermana amigo amiga tio tia vecino vecina trabajador senor senora hombre mujer abuelo abuela alguien`);
  const DOWN_HURT = any('on_the_floor on_the_ground down_on_the_floor down_in is_down laying_there lying_there lying_stiff stiff jerking twitching en_el_piso en_el_suelo tirad[oa]_en temblando sin_moverse engarrotad[oa] ties[oa]');
  const TREE = any('trees? branch branches limbs? arbol arboles ramas?');
  const OVERHEAD = any('wires? lines? power_lines? cables? poles? transformer service_drop lineas? alambres? postes? transformador');
  const MORE = [
    // An engine or its exhaust indoors.
    both(any('generators? generador planta_de_luz exhaust fumes escape humo_del_generador'), INDOORS, 9),
    both(`${any('generators? generador engine motor car carro truck')} (?:[a-z]+ ){0,7}${any('running idling prendido encendido andando')}`, INDOORS, 5),
    // Someone held by, or feeling, the current.
    one(any(`cant_let_go couldnt_let_go wont_let_go cannot_let_go not_letting_go unable_to_let_go no_(?:se_|lo_|la_|los_)?(?:puede|puedo|pueden|podia)_soltar(?:lo|la|se)? no_(?:lo|la)_suelta no_(?:se_)?suelta
      quedo_pegad[oa] se_pego quedaron_pegad[oa]s stuck_to_(?:it|the|a) frozen_to locked_on_to`)),
    both(any('feel feels felt feeling siento siente senti sentimos sienten sintio'), any('electricity current voltage electricidad corriente'), 4),
    both(any('current electricity voltage corriente electricidad'), any('in_the_water through_the_water in_the_pool in_the_tub in_the_shower in_the_faucet in_the_pipes through_me through_my en_el_agua en_la_alberca en_la_regadera en_la_llave'), 5),
    then(any('when whenever every_time each_time if anytime cuando cada_vez si al'), `(?:[a-z]+ )?${any('touch touches touched touching grab grabs grabbed toco toca tocas tocan tocamos tocar agarro agarra agarras')} (?:[a-z]+ ){0,5}${any('tingle tingles tingling tingly buzz buzzes zap zaps bite bites sting stings jolt hurts numb shock shocks toques? toquecitos? calambres? cosquilleo hormigueo corriente pica')}`, 0),
    both(any(`tingle tingles tingly zing zings zinged pins_and_needles prickles? prickly numb arm_jumps hand_jumps jumps_when hair_(?:on_my_[a-z]+_)?stand
      tingled tingling piquetes? cosquillas cosquilleo hormigueo calambres? calambrazos? toques toquecitos? brinca_el_brazo se_me_duerme`),
      `(?:${EQUIPMENT}|${any(`touch touched touching grab grabs grabbed hold holding lean leaned leaning get_in got_in step stepped stairs handle faucet shower sink tub pool ladder water rail railing metal fence siding washer machine fridge stove
        toco toca tocas tocar agarro agarra agarras llave regadera tina alberca piscina agua metal lavadora estufa refri`)})`, 10),
    // A person down beside something electrical.
    both(`${THIRD} (?:[a-z]+ ){0,3}${DOWN_HURT}`, EQUIPMENT, 10),
    then(THIRD, any('not_moving isnt_moving wont_move not_answering not_responding passed_out no_se_mueve no_responde no_contesta no_despierta'), 4),
    // Trees, poles and lightning.
    then(TREE, `(?:[a-z]+ ){0,4}${any('on onto fell hit landed leaning took_down pulled_down ripped tore snapped touching resting laying lying across sobre encima cayo tumbo jalo arranco tocando')} (?:[a-z]+ ){0,4}${OVERHEAD}`, 0),
    then(OVERHEAD, `(?:[a-z]+ ){0,4}${any('under underneath beneath in_the in_a tangled_in caught_in pinned debajo bajo enredad[oa]s?')} (?:[a-z]+ ){0,3}${TREE}`, 0),
    then(any('cords? cables? wires? lines?'), `(?:[a-z]+ ){0,5}${any('utility_post utility_pole power_pole light_pole telephone_pole poste_de_luz')}`, 0),
    then(any('poles? power_poles? utility_poles? telephone_poles? light_poles? postes?'), any('fell fell_over fell_down fallen is_down are_down came_down broke snapped leaning tipped knocked_over knocked_down cracked cayo cayeron caido quebro quebrado tumbado tumbaron ladeado ladeando inclinado inclinando cayendo'), 4),
    both(any('lightning rayo rayos relampago'), any('struck strike strikes hit hits cayo cayeron pego golpeo'), 5),
    // Sounds and sights with no danger word in them.
    both(any('frying bacon tocino friendo frieran beehive bees hornets wisps? neblina vaporcito humareda cloudy plume clouds? cloudy_air puffing puffs white_stuff nubecita nube_(?:negra|oscura|gris) fumarola ribbon curling_up thick_stuff vaping vape flashazos? tiny_lightnings? relampaguitos? lenguita embers? brasas? brasitas? lumbrita castillo_de_feria sizzle like_candle_wax like_wax'), `(?:${EQUIPMENT}|${any('wall walls ceiling pared techo')})`, 10),
    both(any('pipe pipes tuberia tubo manguera cilindro tanque tank fitting regulator'), any('hissing hiss silbando silbido whistling escarchad[oa]'), 8),
    both(any('no_se_apaga wont_go_out cant_put_it_out wont_stop_growing its_growing its_spreading spreading se_esta_extendiendo'), `(?:${EQUIPMENT}|${PLACE})`, 12),
    both('(?:\\d+ volts?|voltage|voltaje)', any('pool ladder water tub bathtub sink faucet shower fence deck alberca piscina tina regadera llave agua'), 8),
    both(any('spitting spits estrellitas chispitas arc_over arcover arcing_over'), EQUIPMENT, 8),
    one(any('agarro_la_(?:alfombra|cortina|pared|cama|ropa|madera) se_paso_a_la se_paso_al ya_agarro')),
    // It will not stop.
    then(any('wont doesnt will_not does_not cant_get_it_to keeps? kept still no_deja_de no_para_de sigue siguen'), `(?:stop |quit |on )?${any('smoking sparking burning arcing smoldering sizzling crackling humeando chispeando quemandose ardiendo sacando_humo echando_humo echando_chispas sacando_chispas')}`, 1),
    then(any('about_to going_to gonna fixing_to is_going_to va_a esta_por a_punto_de'), `(?:[a-z]+ ){0,2}${any('catch_fire start_a_fire burn_down explode blow_up blow incendiarse explotar prenderse quemarse tronar')}`, 0),
    then(any('caught catches catching catch started starting agarro agarra'), any('fire on_fire a_fire fuego lumbre'), 1),
    one(any('on_fire en_llamas en_fuego se_esta_quemando se_estan_quemando se_quema_la se_quema_el se_quema_mi')),
    // Saying so, loudly.
    /^ (?:[a-z]+ ){0,3}(?:emergency|emergencia) (?:[a-z]+ ){0,6}(?:now|asap|right now|immediately|hurry|quick|quickly|fast|please|ya|ahorita|rapido|urgente|pronto|help|ayuda) /,
    one(any('electrical_emergency emergencia_electrica')),
    /^ (?:emergency|emergencia) $/
  ];

  // ── Rule 4, second level: signs that are weaker, or that need a person to look ──
  const CORE = any(`outlets? sockets? receptacles? plugs? switch(?:es)? dimmer panels? subpanel breakers? breaker_box fuse_box fuses? meter wires? wiring cables? cords? transformers? chargers? battery batteries
    inverter junction disconnect extension power_strip fixture furnace heater boiler generator
    enchufes? contactos? multicontactos? tomacorrientes? centro_de_carga pastillas? apagador(?:es)? interruptor(?:es)? tableros? caja medidor fusibles? transformador cargador bateria extension regleta clavija cableado instalacion`);
  const BUSINESS = one(any(`install installed installing installation replace replaced replacing replacement add adding quote estimate price cost how_much need_(?:a|an|new|some|to) want buy bought new battery batteries chirp chirps chirping
    hardwire hardwired interconnect interconnected code required require test tested expired upgrade swap mount relocate move order wired wire_in
    instalar instalen instalacion cambiar cambien cotizacion precio cuanto necesito quiero comprar nuev[oa]s? bateria pila pilas revisar revisen`));
  const MAYBE = [
    one(any('danger dangerous unsafe hazard hazardous peligro peligros[oa]s? riesgoso')),
    one(any('emergency emergencies emergencia emergencias')),
    both(any(`smells? smelling smelled odor odors stinks? stench huele huelen olor olores apesta noises? ruidos? buzzing buzz buzzes humming hums hum vibrating zumbido zumba zumbando zumban
      popping popped clicking crackle growling growl droning chatter whoosh went_up cooked dripping ronquido grillo abejas tufo steam steaming orange red rojo brillante candle sagging hot warm overheating caliente calientes tibio tibia calor heat heats tingle tingles tingly hormigueo cosquilleo flash flashed flashes flashing destello`), CORE, 8),
    both(any('flood floods flooded flooding underwater inundo inundado inundada inundando inundacion se_metio_el_agua'), PLACE, 6),
    then(THIRD, `(?:[a-z]+ ){0,3}${DOWN_HURT}`, 0),
    both(TREE, OVERHEAD, 6),
    both(ALARM, any('beeping beeps beep chirping chirpin chirps pitando pita'), 6),
    // Felt in the body, near water or metal.
    both(any('tickle tickles stings? stinging bites? cramped cramp fluttery yelped yelps buzz hum hums fizzy pica pican picaba chillo brinco brinca brincan'),
      any(`touch touched touching hold holding handle faucet shower sink tub pool water rail railing metal fence siding boots feet hand hands arm
        toco toca tocas tocar agarro agarra llave regadera tina alberca piscina agua metal pies mano manos bebedero plato touches drain bathtub`), 10),
    // Someone who needs power to live.
    both(any('oxygen ventilator dialysis cpap bipap concentrator nebulizer insulin breathing_machine feeding_pump life_support medical_equipment oxigeno respirador concentrador dialisis insulina nebulizador maquina_para_respirar'),
      any('power outage out dark battery tank no_power without_power cutting_out luz sin_luz apagon pila bateria tanque fue_la_luz'), 14),
    // Live parts in reach, or equipment struck.
    both(any('no_cover cover_is_off cover_off cover_is_missing missing_cover without_a_cover pulled_the_cover showing copper bare_metal metal_parts metal_bars exposed open_now its_open sin_tapa quitaron_la_tapa se_ve_el_cobre se_ven_los se_le_ve destapad[oa] dangling reaching_into'), EQUIPMENT, 12),
    both(any('hit backed_into ran_into crashed clipped struck knocked ripped smashed plow forklift excavator pego pegamos golpeo choco chocaron arranco tumbo montacargas'), any('meter transformer pole conduit mast service_drop cabinet pedestal medidor transformador poste tubo acometida gabinete'), 10),
    both(any('dropped_dead wont_go_near refuse refuses muert[oa]s? murio no_quieren? ya_no_quiere'), any(`${CORE.slice(3, -1)}|heater|pump|tank|metal|feeder|water|sink|bebedero|plato|motor|bomba|agua`), 12),
    // Melting, swelling and surging in other words.
    both(any('gooey soft droopy taffy sticky fused warped deformed bulging swollen sweet chiclos[oa] aguad[oa] inflad[oa] pegajos[oa] deformad[oa] una_sola_pieza brown_spot dark_spot cafecit[oa] rojito brasa toasty calientit[oa] sparkles? sparkling twice_as_bright super_bright way_brighter alumbran_el_doble bien_brillos[oa]s flops'), EQUIPMENT, 10),
    both(any('water agua snowmelt deshielo rain lluvia'), CORE, 10),
    one(any('pegad[oa] stuck_to electrified short_circuit short_circuited shorted_out shorting corto_circuito cortocircuito hizo_corto un_corto')),
    both(any(`should_i_be_worried should_we_be_worried is_it_safe is_this_safe is_that_safe is_this_normal is_that_normal is_it_normal not_normal not_safe doesnt_seem_right doesnt_look_right doesnt_feel_right something_is_wrong somethings_wrong
      es_normal es_seguro no_es_normal algo_anda_mal scared afraid worried nervous terrified freaking panicking miedo asustad[oa]s? preocupad[oa]s? preocupa`), EQUIPMENT, 12),
    both(any('hurry come_now come_quick come_quickly come_fast right_away right_now asap immediately apurense apurese rapido ahorita urgente urgent'), any('help ayuda ayudenme ayudeme please_come vengan venga send_someone need_someone manden_a_alguien'), 6),
    both(any('exhaust fumes escape'), INDOORS, 8),
    both(any('headaches? head_is_pounding sick ill dizzy nauseous vomiting threw_up flu fell_asleep acting_drunk gagging coughing sleepy drowsy confused slurring duele_la_cabeza dolor_de_cabeza mareos? nauseas enferm[oa]s?'), any('gas furnace heater generator boiler fireplace stove garage mudroom basement estufa calentador generador caldera cochera manguera'), 14),
    both(any('apesta apestan stinks reeks hiede'), PLACE, 6)
  ];

  // Words that are a sign by themselves.
  const ALONE = [
    one('(?:smok(?:e|es|ed|ey|y|ing)|fires?|flam(?:e|es|ing)|burn(?:s|ing|ed|t)|burn marks?|smolder(?:ing|s)?|smoulder(?:ing|s)?|torched|scorch(?:ed|ing|es)?|charred|singed|ablaze|blaze|inferno|alight|ignit(?:ed|ing|es)|engulfed)'),
    one('(?:rotten eggs?|huevos? podridos?|spark(?:s|ed|y|ing)|melt(?:s|ed|ing)|explod(?:e|es|ed|ing)|erupted|explosions?|carbon monoxide|monoxide|monoxido)'),
    then('spark', any('from in at when came coming flew out'), 3),
    then(any('a the big huge little saw see'), 'spark', 2),
    one('(?:shock(?:s|ed|ing)?|electrocut[a-z]+|zapped)'),
    one('(?:humos?|humitos?|humead?[a-z]*|fuegos?|incendios?|incendi[a-z]+|lumbre|chispas?|chispaz[oa]s?|chispe[a-z]+|quemando(?:se)?|quemandose|quemad[oa]s?|se quemo|se quema|quemazon|chamuscad[oa]s?|chamusquina|ardiendo|en llamas|flamazos?|llamaradas?|quemo (?:la|el|mi|una|un|las|los) [a-z]+)'),
    one('(?:derriti[a-z]+|derreti[a-z]+|derrite[a-z]*|explot(?!acion)[a-z]+|explosion|explosiones|estall[a-z]+|corrientazos?|se electrocut[a-z]+)'),
    then(any('en hay con salen saliendo sale veo vi unas las tiene echa echando saca sacan sacando avienta aventando'), '(?:llamas|flamas)', 2),
    then('(?:llamas|flamas)', any('en saliendo por adentro dentro del de salen'), 1),
    then('se (?:esta )?(?:prendio|encendio|prendiendo|prende)', any('panel caja enchufe contacto cable cortina casa garaje pared techo carro medidor apagador breaker fuego solo sola arbol sillon cama colchon sofa alfombra cocina cuarto extension calentador horno'), 3),
    /^ live wires? | (?:touch(?:ed|ing)?|exposed|bare|a|is|has) live (?:wires?|cables?|outlet) | live (?:wires?|cables?) (?:on|in|hanging|outside|down|near|by|exposed|sticking|at) /
  ];
  // ── Rule 2: named things. Tied to the sign word itself; the only readings that erase a sign ──
  const STREET = '(?:st|street|ave|avenue|rd|road|dr|drive|ln|lane|way|blvd|boulevard|ct|court|pl|place|cir|circle|pkwy|parkway|trail|trl|loop|ridge|creek|canyon|hill|hills|pass|terrace|heights|estates|subdivision|neighborhood|hwy|highway)';
  const IN_A_NAME = '(?:smok(?:e|y|ey)|fires?|flames?|sparks?|burns?|burning|burnt|blaze|shock|floods?|ember|embers|cinder|lightning|thunder|storm|rayo|relampago|trueno|cenizas?|fuego|humo|llamas?|chispas?|incendio|lumbre|quemad[oa])';
  const SURNAME = '(?:burns|sparks|blaze|flood|floods|fuego|humo|llamas|shock|ember|flames|burn|spark|blaze)';
  const TITLE = '(?:last name|last name is|surname|surname is|mr|mrs|ms|miss|dr|sr|sra|srta|senor|senora|senorita|don|dona|officer|inspector|name is|names|named|llamo|apellido|apellido es|nombre es|ask for|pregunte por|attn|attention|c o|care of|contact is)';
  const BILL = '(?:bill|bid|bids|price|prices|pricing|cost|costs|invoice|estimate|quote|charge|total|number|amount|precio|precios|costo|cuenta|factura|cotizacion|presupuesto|recibo)';
  const MADE_OF = '(?:detectors?|detectores|alarms?|alarmas?|sensors?|sensor(?:es)?)';
  const RISK = '(?:smoke|fire|co|co2|carbon|monoxide|gas|heat|combo|combination)';
  const RIESGO = '(?:humos?|gas|monoxido|carbono|incendios?|fuego|calor|co)';
  // [pattern, what is left in its place]
  const NAMED = [
    // Streets, people and businesses.
    [new RegExp(` ${IN_A_NAME} (?:(?!(?:on|in|at|across|down|up|by|near|the|my|our|a|of|from|and|is|was|this|that|next|coming)\\b)[a-z]+ )?${STREET} `, 'g'), ' street '],
    [new RegExp(` (?:calle|avenida|av|ave|privada|camino|paseo|colonia|fraccionamiento|rancho|cerrada|callejon|bulevar) (?:del? |la |los |las |el )*${IN_A_NAME} `, 'g'), ' street '],
    [new RegExp(` ${TITLE} (?:\\| )?(?:[a-z]+ )?${IN_A_NAME} `, 'g'), ' surname '],
    [new RegExp(` (?:the )?${SURNAME} (?:family|familys|residence|household|account|job|project|property|estate|wedding|electric|plumbing|roofing|construction|llc|inc|co|company|and sons|brothers|bros|rd|st|ave|pizza|grill|bbq|cafe|taqueria|tacos|restaurant|restaurante|bar|brewing|brewery|coffee|bakery|salon|church|school|elementary|ranch|farms?|apartments|condos|hoa|glen|park|plaza|mall|center) `, 'g'), ' surname '],
    [new RegExp(` (?:familia|los|sr|sra) ${IN_A_NAME} `, 'g'), ' surname '],
    [/ (?:sra|sr|senora|senorita|dona|tia|abuela|comadre|hermana|madre) socorro /g, ' surname '],
    [new RegExp(` (?:taqueria|panaderia|restaurante|restaurant|tienda|carniceria|tortilleria|cafe|bar|salon|rancho|pizzeria|ferreteria|taller|llantera|iglesia|escuela|tacos|mariscos|carnitas|birrieria|birria|pollos|asadero|cocina|antojitos|called|llamad[oa]) (?:el |la |los |las |de |del )*${IN_A_NAME} `, 'g'), ' business '],
    [/ (?:smokeys?|smokys?|sparkys?|blazes?|fuegos?) (?:bbq|barbecue|grill|pizza|bar|cafe|tacos|diner|food truck|electric|plumbing) | (?:aurora|denver|city|county|volunteer|local|metro|south metro|west metro|north metro|rural|the) fire(?: (?:dept|department|district|rescue|station|marshal|protection district))? (?=\||$)| firefighters? | firemen | fireman | bomberos? /g, ' '],
    // Alarms and detectors keep their noun, so one that is sounding is still seen.
    [new RegExp(` ${RISK}(?: (?:and|or|y|n|${RISK.slice(3, -1)})){0,4} (detectors?|alarms?|a larms?|a alarms?|sensors?|testers?|units?) `, 'g'), ' $1 '],
    [new RegExp(` (${MADE_OF}) (?:(?:de|del|contra|para|for|of) )?${RIESGO}(?: (?:de|y|e|o|${RIESGO.slice(3, -1)})){0,4} `, 'g'), ' $1 '],
    // Products and trades.
    [/ (?:a|the|no|need|needs|install|installed|missing|having a|for a) fire ?stop(?:s|ping)? | (?:clears?|vents?|removes?|exhausts?|pulls?|sucks?) (?:the |out |out the |up the )?smoke | leak (?:detectors?|detection|sensors?) | (?:deals?|sales?|prices?|savings) (?:is|are) on fire /g, ' '],
    [/^ (?:hi |hello |hey |please |\| )*fires? (?:it |them )?up (?:the|my|our|a|an|this) /g, ' '],
    [/ fire (?:pits?|places?|woods?|walls?|fighters?|fly|flies|station|stations|department|dept|marshals?|marshall|chief|codes?|rated|ratd|rating|caulk|caulking|foam|block|blocking|sprinklers?|suppression|inspections?|inspectors?|insp|escape|doors?|proof|proofing|resistant|resistance|safety|drill|tables?|bowls?|glass|feature|features|watch|truck|exit|season|insurance|dampers?|rings?|retardant|blanket|barrier|sealant|protection|systems?|pump|hydrant|lane|sale|stick|tv|tablet|extinguishers?) /g, ' '],
    [/ (?:fire ?stop(?:s|ping)?|firestopp?(?:ing)?) (?:caulk|caulking|foam|sealant|putty|collars?|material|inspection|system|products?|work) /g, ' '],
    [/ (?:camp ?fires?|bon ?fires?|fireworks (?:stand|show|store|display)|fogatas?|chimeneas?) /g, ' '],
    [/ (?:pozo|mesa|hoyo|fuente|puerta|seguro|codigo|departamento|estacion|extintor(?:es)?|extinguidor(?:es)?) (?:de|para|contra|del) (?:el |los )?(?:fuego|fogata|incendios?|bomberos) /g, ' '],
    [/ (?:a prueba de|anti|retardante de|resistente al?) (?:el )?(?:fuego|incendios?|chispas?|explosion|explosiones|humo|agua) /g, ' '],
    [/ (?:carbon )?monoxide (?:rules?|codes?|clearances?|requirements?|laws?|safety|poisoning rules) /g, ' '],
    [/ smoke (?:machines?|shop|house|free|tests?|testing|glass|gray|grey|hoods?|signals?|evac|color|colored|tint|tinted|rings?|wood|meat|ribs|brisket) /g, ' '],
    [/ (?:no|non) smoking (?:signs?|area|zone|policy|rule|rules|building|unit|property|section) | non smoking | smoking (?:area|section|meat|ribs|deal|deals|hot deal|room|porch|patio|lounge|jacket|brisket|fast) | smoking (?:a |some )?(?:cigarettes?|cigars?|weed|pot|brisket|ribs|meat) /g, ' '],
    [/ smoked (?:glass|pendants?|meats?|brisket|acrylic|mirror|bulbs?|lamp|shade|shades|salmon|globes?|ribs|turkey) | (?:meat|pellet|electric|bbq|barbecue|traeger|offset|backyard) smokers? | dumpster fire | derretir (?:el |la )?(?:hielo|nieve) | (?:me|nos|lo|la) dej(?:o|aron) en shock /g, ' '],
    [/ (?:extractor(?:es)?|campanas?|salida|ducto|maquinas?|ventilador) (?:de|para|del) (?:el |los )?humos? | humo de (?:la parrilla|cocinar|la carne|cigarro|lena) | ahumad[oa]r?(?:es)? /g, ' '],
    [/ spark ?plugs? | sparkplugs? | spark (?:arrestors?|gaps?) | bujias? /g, ' '],
    [/ shock(?:s)? (?:proof|protection|protector|protected|absorbers?|resistant|safe|collars?) | (?:sticker|price|culture) shock(?:ed)? /g, ' '],
    [/ explosion ?proof | explosionproof /g, ' '],
    [/ burn in | burnin | (?:wood|pellet|oil|clean|slow|coal) (?:burning|burn|burner|fired) | burn(?:s|ed|ing|t)? (?:wood|fuel|energy|money|calories|barrel|pile|ban|orange|sienna|umber|rate) | (?:burning|quemando) (?:man|question|desire|pregunta) /g, ' '],
    [/ (?:lights?|lites?|lamps?|bulbs?|lanterns?|leds?) (?:that |which )?looks? like (?:real )?flames? | (?:lights?|lamps?|bulbs?|leds?) (?:are |were |been |stay |left |kept |keep |theyre |they are |they )+burning (?:all (?:day|night)|24) /g, ' '],
    [/ flames? (?:effect|look|looking|style|less|retardant|resistant|tip|shaped|bulbs?) | (?:fake|faux|led|artificial) (?:flicker(?:ing)? )?flames? /g, ' '],
    [/ (?:efecto|estilo|forma|tipo) (?:de )?(?:flamas?|flames?|llamas?|fuego|velas?) /g, ' '],
    [/ (?:me|nos|le|les|te|tu|lo|ya|quien|como|cuando|porque|que|si|y|luego|manana|no) (?:me |nos |le |les |lo |la )?llamas? | llamas? (?:a|al|por|para|cuando|manana|luego|despues|antes) /g, ' '],
    [/ (?:ice|snow|roof|gutter|candle|wax) melt(?:ing|ers?|s)? | melt(?:s|ing|ed)? (?:the |all |any |off )?(?:the )?(?:ice|snow|wax|chocolate|cheese) | tuna melts? /g, ' '],
    [/ (?:bulbs?|lights?|lites?|lamps?|leds?|lightbulbs?|ballasts?|motors?|elements?|fuses?|focos?)(?: [a-z]+){0,3} (?:burn(?:ed|t|s)? out|burnout) | (?:burn(?:ed|t) out|burnout) (?:[a-z]+ ){0,2}(?:bulbs?|lights?|lites?|lamps?|leds?|lightbulbs?|ballasts?|motors?|elements?|fuses?) /g, ' '],
    [/ (?:focos?|bombill[oa]s?|lamparas?|luz|luces|led|leds|fusibles?|motor|resistencia|balastros?)(?: (?:se|me|nos|ya|esta|estan|que))* (?:quemad[oa]s?|quemo|quemaron|fundio|fundid[oa]s?) | (?:quemad[oa]s?|fundid[oa]s?) (?:los |las |el |la )?(?:focos?|bombill[oa]s?|lamparas?|luces|fusibles?) | (?:quemo|fundio) (?:el|un|la|otro) (?:foco|bombillo|bombilla|lampara|fusible) /g, ' '],
    // Things with "hot", "water", "wet", "gas" or "line" in their names.
    [/ whole (?:house|home) | hot rocks /g, ' '],
    [/ (?:hot|warm) (tubs?) /g, ' $1 '],
    [/ (?:hot|warm) (?:water|wax|glue|shower|dogs?|food|plates?|days?|weather|summer|price|yoga|chocolate|sauce|deal|deals|topic|white|light|lights|lighting|leds?|glow|regards|welcome|wishes|colors?|tone) /g, ' '],
    [/ water (heaters?|tanks?|lines?|main) /g, ' $1 '],
    [/ water (?:softeners?|pumps?|features?|wells?|tanks?|coolers?|fountains?|company|main|line|lines|bill|proof|resistant|tight|filter|dispenser|valve|treatment) | waterproof(?:ing)? /g, ' '],
    [/ (?:calentador(?:es)?|bombas?|tanques?|filtro|llave|toma|recibo|cuenta) (?:de|para|del) (?:el |la )?(?:agua|luz|gas) | agua caliente | luz calida /g, ' '],
    [/ flood (?:lights?|lamps?|lites?|zone|insurance|plain) | floodlights? | wet (?:bars?|rated|location|locations|room) | rain (?:check|gutters?|barrel|or shine) /g, ' '],
    [/ gas (?:stations?|bill|bills|company|prices?|mileage|money|fireplace|logs?|inserts?) | (?:run on|runs on|propane or|vs|versus) gas | gas (?:or|vs|versus|to) (?:electric|propane|diesel) /g, ' '],
    [/ (?:phone|telephone|internet|landline|land|fax|dsl|fiber|tv|network|ethernet|data|assembly|production|product|bottom|subject|signature|property|lot|clothes|fishing|credit|dead|time|date|dotted|first|next|top) lines? | lineas? (?:telefonicas?|de telefono|del telefono|de internet|de credito) | (?:phones?|internet|wifi|website|site|system|server|servers|app|email|portal) (?:is|are|was|were|has been|went|goes) down /g, ' '],
    [/ lines? (?:down )?(?:at|on) (?:the |your |my )?(?:bottom|page|form|estimate|invoice|quote|contract) | which (?:[a-z]+ ){0,4}hot (?:wire|leg|side|conductor) /g, ' '],
    [/ (?:one hot (?:outlet|plug)|glow in the dark|hot swappable|hot swap|underwater (?:pool |pond |led )?(?:lights?|lighting|lamps?)|red light camera|orange juice|burnt orange|black friday|pop ?ups?|pop (?:in|by|over)|power ?point) /g, ' '],
    [/ (?:proteccion|breakers?|interruptor(?:es)?|contra|detector(?:es)?|fallas?)(?: [a-z]+){0,2} arcos? electricos? | arc ?fault[a-z]* | afcis? | arc (?:welder|welding|lamp|flash study|flash label|flash labels|flash training) /g, ' '],
    [/ lightning (?:rods?|protection|arrest[a-z]*|fast|speed|deal|bolt logo) | pararrayos /g, ' '],
    [/ emergency (?:stops?|buttons?|lights?|lighting|exits?|generators?|power|backup|fund|rates?|fee|fees|number|numbers|contacts?|ballasts?|disconnects?|service|services|calls?|hours|kit|shut ?offs?|egress|battery|line|visits?|repairs?|work) | (?:luces|luz|salida|planta|generador|servicios?|contacto|numero|paro|boton|botones) de emergencias? | emergency (?:room|medical technician) /g, ' '],
    // A routine trip of a breaker or fuse.
    [/ breakers? (?:for (?:the |my |our )?[a-z]+ (?:[a-z]+ )?)?(?:(?:just|keeps?|kept|has|have|had|is|are|was|always|only|that|which|it) )*(?:popped|popping|pops|pop) | (?:popped|pops|popping|pop|blew|blows|blown|blowing) (?:a|the|another|that|this|one|two|my|our) (?:breakers?|fuses?) | (?:fuses?|breakers?) (?:is |are |was |keeps? |kept |has |have |just )*(?:blown|blew|blows|blowing) (?!up|off|out of|apart)/g, ' '],
    // Figures of speech with their object.
    [new RegExp(` ${BILL} (?:[a-z]+ ){0,5}(?:was|is|were|came as) (?:a|quite a|such a) shock | (?:he|she|they|hes|shes|theyre|you|youre|im|is he|is she|are they) (?:is |are |was |just )*blowing smoke | out of the water | (?:echa|echan|echando|anda que echa) chispas de (?:puro )?(?:gusto|coraje|contento|contenta|enojo|alegria|felicidad) | anda que echa chispas `, 'g'), ' '],
    [new RegExp(` ${IN_A_NAME} (?:[a-z]+ )?(?:bbq|barbecue|catering|welding|brewing|brewery|roofing|landscaping|construction|pizza|grill) `, 'g'), ' business '],
    [new RegExp(` ${BILL} (?:[a-z]+ )?(?:blew|blows|blown) up | (?:blew|blown) up (?:from|to) \\d+ | cover ?plates? `, 'g'), ' '],
    [/ (?:gave|give|gives|giving|almost had|about had|nearly had|about gave|almost gave|nearly gave) (?:me |us |him |her )?a heart attack | casi me da (?:un|el) infarto | como (?:un )?rayo | (?:naranja|color|tono|cafe) quemad[oa] /g, ' '],
    [new RegExp(` (?:was|am|im|were|is|are|estoy|quede) (?:so |really |pretty |honestly )?shocked (?:\\| )?(?:the|your|la|el|su|mi|that the) ${BILL} `, 'g'), ' '],
    [/ (?:tech|techs|technician|crew|guys|team|electrician|installer|apprentice|estimator|rep|[a-z]+ surname) (?:[a-z]+ )?(?:was|were|is|are) on fire | (?:estoy|ando|andamos|estamos|im|i am|we are|were) on fire (?:en el trabajo|en el jale|at work|this week|lately|today lol) /g, ' '],
    [new RegExp(` shock(?:ed|ing|er)? (?:[a-z]+ ){0,1}(?:at|by|to see|to hear|with|about|over|how|when i saw|when i got|when i opened|when i read) (?:[a-z]+ ){0,4}(?:${BILL}|much|low|high|good|cheap|expensive|fast|quick|quickly|nice|clean|great|reasonable|little|affordable) `, 'g'), ' '],
    [new RegExp(` ${BILL} (?:[a-z]+ ){0,3}(?:shock(?:ed|ing)? me|is shocking|was shocking|are shocking|were shocking|shocked (?:me|us)|me (?:dejo|dejaron) en shock) | (?:en|quede en|quedo en|quedamos en) shock (?:con|por|de|cuando vi) `, 'g'), ' '],
    [/ shocked (?:that|to (?:see|hear|find|learn)|when i (?:saw|heard|read|found out)) (?:that )?(?:you|your|they|he|she|the (?:crew|guys|tech|technician|electrician|office)|it (?:was )?(?:so|that)) /g, ' '],
    [/ dying (?:to|for|light|lights|bulb|battery) | (?:on fire|killing it|crushing it) (?:this|lately|today|with) (?:year|season|week|month|quarter|these|those|the (?:sales|reviews|jobs)) | (?:team|crew|guys|sales|business|company|broncos|nuggets|avalanche|rockies) (?:is|are|was|were) on fire | fired up (?:about|for|to) | (?:got|get|getting|was|were|am|is) fired (?:from|by|for|last|yesterday|today) /g, ' '],
    [/ (?:sparked|sparks?) (?:an?|my|our|some|the|his|her) (?:idea|interest|thought|conversation|debate|joy|curiosity)s? | spark (?:of|joy) | blew (?:my|our|his|her) mind | blown away | blew (?:me|us) away | (?:burn(?:ed|t)|burning) (?:through )?(?:my|our|the|his|her) (?:budget|savings|money|cash|pto|vacation|time|bridges?) | (?:money|cash) to burn | burn(?:ed|t) out (?:on|from|at) | (?:im|feel|feeling|am|so) burn(?:ed|t) out /g, ' '],
    [/ (?:fire|fires|fired|firing) (?:him|her|them|you|me|us|the (?:guy|contractor|electrician|crew|company|handyman|plumber)|that (?:guy|contractor|electrician)|my (?:contractor|electrician|handyman)) | (?:to|ill|we|i|you|they|can|cant|wont|will|would|doesnt|didnt|dont|does|not|it|then|never|always|just|please|generator|gen|unit|he|she|when|before|lets|if|should|could|engine|motor|furnace|compressor) fire(?:s|d)? (?:it |her |them |this |that |the [a-z]+ |my [a-z]+ |our [a-z]+ )?(?:right |back )?up (?!in |into |inside |on |the wall|there|here)/g, ' ']
  ];

  // ── Rule 3: ways of talking. They can lower a sign, and erase it only when it stands alone ──
  const LONG_AGO = '(?:(?:years?|months?|summers?|winters?|decades?) (?:ago|back)|back in the \\d0s|in the \\d0s|en los \\d0s?|last (?:year|summer|winter|fall|spring|month)|back in \\d{4}|in (?:19|20)\\d\\d|hace (?:[a-z0-9]+ )?(?:anos?|mes(?:es)?)|(?:ano|verano|invierno|mes) pasado)';
  const FIRES = '(?:fires?|incendios?|smoke|humo|sparks?|chispas?|explosion|flames|shocked|burned|burnt|burned down|electrical fire|house fire|kitchen fire)';
  const WAS = '(?:had|was|were|suffered|survived|after|since|following|from|recovering from|due to|because of|tuvimos|tuvo|tuve|hubo|sufrimos|despues del?|desde el|por el)';
  const TALK = [
    // It happened long ago, and is told as a story.
    new RegExp(` ${WAS} (?:a |an |the |our |my |that |one |some |el |la |un |una |aquel )?(?:[a-z]+ )?${FIRES}(?= (?:[^ ]+ ){0,8}${LONG_AGO})`, 'g'),
    new RegExp(` ${LONG_AGO}(?: [^ ]+){0,6} ${WAS} (?:a |an |the |our |my |that |one |some |el |la |un |una )?(?:[a-z]+ )?${FIRES} `, 'g'),
    // It is being asked about, guarded against or ruled out.
    / (?:prevent|prevents|preventing|avoid|against|rules on|in case of|risk of|danger of|worried about|(?:could|can|would|might|may|will|does|what|not) (?:this |that |it |they |these )?(?:cause|start)|protect from|protects from|protection from|chance of|possibility of|could it|can it|would it|will it) (?:a |an |any |house |electrical |another |la |el |un )*(?:fires?|shocks?|explosions?|sparks?|smoke|fuego|incendios?|chispas?|humo) /g,
    / (?:contra|antes del|riesgo de|riesgos de|en caso de|prevenir|evitar|prevencion de|marca con riesgo de|peligro de) (?:el |los |un )?(?:fuego|incendios?|chispas?|explosion|explosiones|humo|descargas?|toques?) /g,
    / (?:fire|shock|burn|explosion|trip|safety) (?:hazards?|risks?) | (?:for|about|regarding|per) (?:fire|smoke|shock) (?:code|safety|purposes|reasons|rating) /g,
    / (?:is|are|one|other|ones) for (?:shocks?|fires?|sparks?|arcs?) | (?:if|in case|si|when|cuando) (?:there is|theres|there was|there were|we have|we had|hay|hubiera|hubiese) (?:ever )?(?:a |an |un )?(?:fire|fuego|incendio|shock|gas leak) | (?:says|say|reads|saying|word|words|called|named|labeled|marked) (?:fire|smoke|danger|shock|hot|fuego) /g,
    / (?:no|sin|no more|not any|without|never any|there is no|theres no|no signs? of|ni) (?:smoke|smoking|sparks?|sparking|fire|flames?|burning|burning smell|smell|smells|shock|shocks|humo|chispas?|fuego|llamas|olor|olores|descargas?) /g,
    / (?:hasnt|havent|didnt|never|doesnt|not|isnt|wasnt|no ha|nunca|no) (?:[a-z]+ )?(?:popped|pop|blown|blew|tripped|sparked|sparking|smoked|smoking|burned|burning|shocked anyone|tronado|chispeado|quemado) /g,
    / (?:cant|cannot|dont|doesnt|wont|not|never|nobody|no one|without|avoid|prevent|so (?:nobody|no one)) (?:[a-z]+ ){0,2}(?:gets? |getting |be |being )?(?:shocked|shocks?|electrocuted|burned|hurt) /g,
    / no (?:dan|den|da|de) (?:toques?|descargas?|corriente) | (?:para que|que) no (?:[a-z]+ ){0,3}(?:toques?|descargas?|electrocuten?|quemen?) /g,
    / (?:quit|quitting|gave up|give up|stopped|dejar de|deje de|dejo de) (?:smoking|fumar) | (?:i|we|he|she|they|who|people|tenants?|guests?|neighbors?) (?:all |only |still |used to |dont |doesnt |never |sometimes )?smokes? /g,
    new RegExp(` (?:flooded|flooding|flood|inundo|inundacion)(?= (?:[^ ]+ ){0,3}${LONG_AGO})`, 'g'),
    new RegExp(` ${LONG_AGO}(?: [^ ]+){0,6} (?:flooded|flood|inundo|inundaron)(?= )`, 'g'),
    / (?:is|are|was|looks?|looking|came out|turned out) fire (?=\||$)|^ no (?:emergency|emergencia|es emergencia|urgente) /g,
    new RegExp(` if (?:a |the |my |our )?(?:[a-z]+ ){1,2}ever (?:fell|falls|fall|hit|hits|came down|comes down|landed|lands) | (?:lightning|rayo) (?:strike|strikes|struck|hit)(?= (?:[^ ]+ ){0,4}${LONG_AGO})`, 'g'),
    // Work to be done on lines, not lines that fell.
    / (?:run|drop|fish|pull|bring|route|feed|bury|move|install|extend|add|hang|bajar|pasar|enterrar|meter|poner|instalar|jalar|quitar|quiten) (?:[^ ]+ ){0,3}(?:wires?|cables?|lines?|power lines?|lineas?) (?:[^ ]+ )?(?:down|for|to|over|under|up|por|para|al|hasta) /g,
    / (?:when|if) (?:one|any|either) (?:[^ ]+ )?(?:goes|go) off (?:they all go off )?/g,
    / (?:not|isnt|no|wasnt) an? (?:[^ ]+ )?emergency | no es (?:una |ninguna |de )?emergencia | not emergency | non ?emergency | nada (?:urgente|de emergencia) | (?:in case of|for|for an|for any|if there is an|if we have an|if i have an|during an|en caso de|por si hay una|para) (?:an )?(?:emergency|emergencies|emergencias?) | (?:do you|do yall|you guys|can you|ofrecen|tienen|hacen|atienden|manejan) (?:[a-z]+ ){0,4}(?:emergency|emergencies|emergencias?) /g,
    // A dead bulb somewhere else in the message.
    / burn(?:ed|t) out | burnout | (?:theyre|they are|lights are|lights were|stay|stays|left|leave them) burning all (?:day|night) /g
  ];


  const BEEP = MAYBE.findIndex((pattern) => pattern.source.includes('chirpin'));

  /** Take named things, or ways of talking, out of a text that still has its sentence marks. */
  function without(text, patterns) {
    let left = text;
    // Twice, because two side by side share the space between them.
    for (let round = 0; round < 2; round += 1) {
      for (const entry of patterns) {
        const pattern = entry.exec ? entry : entry[0];
        left = left.replace(pattern, entry.exec ? '  ' : ` ${entry[1]} `).replace(/ {2,}/g, ' ');
      }
    }
    return left;
  }

  /** Is there a sign in this text, once the sentence marks are gone? */
  function hasSign(marked) {
    const text = unmarked(marked);
    const lowBattery = BATTERY_CHIRP.test(text);
    return TOGETHER.some((pattern, index) => !(index === 0 && lowBattery) && pattern.test(text))
      || MORE.some((pattern) => pattern.test(text))
      || ALONE.some((pattern) => pattern.test(text));
  }

  // Work that is done, from someone pleased with it: "thanks for fixing the outlet that was sparking".
  const FIXED = '(?:fix(?:ed|ing)|repair(?:ed|ing)|replac(?:ed|ing)|rebuilt|sorted|took care|bonded|arregl[a-z]+|repar(?:o|aron|ado|ar)|cambi(?:o|aron|ado|ar))';
  const PLEASED = '(?:perfect(?:ly|o|amente)?|great|works? (?:fine|good|well)|working (?:fine|good|well|great|perfectly)|no (?:issues|problems|problemas?)|checks out|signed off|hasnt come back|ever since|been (?:fine|good|great)|muy bien|funciona(?:ndo)? (?:bien|perfecto)|ningun problema|quedo arreglad[oa]|sigue perfecto|close my ticket|review|five stars|appreciate)';
  const FINISHED = new RegExp(` (?:thanks?|thank you|gracias|appreciate) .*${FIXED} | ${FIXED} .*${PLEASED} | ${PLEASED} .*${FIXED} `);
  const AGAIN = / (?:again|is back|came back|coming back|otra vez|de nuevo|volvio|worse|peor|but now|pero ahora|right now|ahorita|help|ayuda|911) /;

  /** 'certain', 'possible' or 'none'. */
  function dangerLevel(value) {
    const all = normalize(value);
    if (all.length < 4) return 'none';
    if (FIRST.some((pattern) => pattern.test(unmarked(all)))) return 'certain';
    const named = without(all, NAMED);
    const talked = without(named, TALK);
    if (hasSign(talked)) return FINISHED.test(unmarked(talked)) && !AGAIN.test(unmarked(talked)) ? 'possible' : 'certain';
    // Rule 3: a way of talking lowered every sign there was. With a thing beside it, someone looks.
    if (hasSign(named) && THING.test(unmarked(named))) return 'possible';
    const text = unmarked(talked);
    if (MAYBE.some((pattern, index) => !(index === BEEP && BATTERY_CHIRP.test(text)) && pattern.test(text))) return 'possible';
    if (ALARM_WORD.test(text) && text.split(' ').length <= 8 && !BUSINESS.test(text) && !BATTERY_CHIRP.test(text)) return 'possible';
    return 'none';
  }

  const looksLikeEmergency = (value) => dangerLevel(value) === 'certain';
  const mayBeDanger = (value) => dangerLevel(value) !== 'none';

  globalThis.PHOENIX_DANGER = Object.freeze({ dangerLevel, looksLikeEmergency, mayBeDanger, normalize, DANGER_LINE, SAFETY_FIRST, IF_NOW });
}());
