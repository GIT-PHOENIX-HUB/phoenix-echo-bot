/**
 * Phoenix Electric - which messages mean someone may be in danger
 *
 * ONE RULE SET, TWO COPIES. This file is the same, byte for byte, in phoenix-echo-bot
 * (src/danger-rules.js) and phoenix-electric-miniapp (miniapp/danger-rules.js). Change both
 * together. Tests in both repositories fail when they differ. It is a plain page script, so
 * the app can load it as it is. It must run on older phones: no lookbehind in patterns.
 *
 * How it works:
 * 1. Every word is put into one plain spelling: small letters, no accents, and a misspelled
 *    word is turned into the word it most looks or sounds like ("smoek", "uele", "insendio").
 * 2. Pairs that mean danger together are looked for: a smell and something burnt, an alarm
 *    and "won't stop", water and an outlet, a cable and "fell".
 * 3. Harmless uses are taken out ("fire pit", "smoke detector install", "spark plugs").
 * 4. If a danger word is still there, it counts.
 *
 * When unsure it says danger. An unneeded warning costs a moment; a missed one can cost a life.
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
    fire: 'fier fyre firee', fires: 'fiers', gas: 'gass gaz gaas gazz', smell: 'smel smeel', smells: 'smels smeels smellz',
    smoke: 'smok smoak smokee', smoker: 'smokr smoaker', shock: 'shok', shocked: 'shoked shokd shockd', shocking: 'shoking',
    leak: 'leek leeck', leaking: 'leeking', down: 'donw dwon', blew: 'bleww', boom: 'booom', bang: 'bagn', burning: 'buring burnin',
    carbon: 'carben carbin', monoxide: 'monoxid', house: 'hosue hause', fell: 'fel', hot: 'hott', sick: 'sik', dizzy: 'dizy dissy',
    wire: 'wier wyre', sparks: 'sprks', sparking: 'sprking', flashes: 'flashs', melted: 'meltd', water: 'watr wter', power: 'powr pwr',
    breathing: 'breething', smoking: 'smokng smokin', breaker: 'braker breker brakr', breakers: 'brakers brekers', gasping: 'gaspin',
    according: 'acording acordin acordingly', swapped: 'swaped', wrapped: 'wraped', burnt: 'brunt', alarm: 'alam alrm',
    'power line': 'powerlin powrline powerline', 'power lines': 'powerlines', 'breaker box': 'breakerbox brakerbox brekerbox',
    'live wire': 'livewire', 'fire place': 'fireplace firplace', 'fire pit': 'firepit', 'hot tub': 'hottub', 'blew up': 'blewup', 'power strip': 'powerstrip',
    'water heater': 'waterheater', 'smoke alarm': 'smokealarm', 'on fire': 'onfire',
    propane: 'propain propan', glass: 'glas', place: 'palce', ceiling: 'cieling ceilling cealing', tumbo: 'tunbo', oye: 'olle',
    roof: 'rouf ruf', wall: 'wal walll', hay: 'ay ahi', gases: 'gasses', humo: 'umo jumo', huele: 'uele guele juele wele', olor: 'holor',
    agua: 'awa aua', luz: 'lus lux', cayo: 'callo', cable: 'kable cavle cabel', llamas: 'yamas', calla: 'caya', llave: 'yabe llabe',
    toques: 'tokes', toque: 'toke tokazo toqazo tokeson toqueson', corriente: 'coriente korriente', dio: 'dyo'
  };

  // Real words that look like a danger word and are not one.
  const NOT_MISSPELLED = new Set((
    'able abriendo abusing according admitting aging agravado aguda aires airing alcance alianza alienate alienta '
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

  // Looking for a near match is the slow part, so one message gets a limited number of tries.
  const MOST_TRIES = 3000;
  const MOST_LETTERS = 70000; // longer than any chat app sends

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

  function normalize(value) {
    let text = String(value === null || value === undefined ? '' : value);
    if (text.length > MOST_LETTERS) text = `${text.slice(0, MOST_LETTERS / 2)} ${text.slice(-MOST_LETTERS / 2)}`;
    const seen = new Map();
    const words = plain(text).replace(/['’`´]/g, '').replace(/[^a-z0-9]+/g, ' ').trim().split(' ').map((raw) => {
      const word = raw.replace(/([a-z])\1{2,}/g, '$1$1');
      if (spelled.has(word)) return spelled.get(word);
      if (!seen.has(word)) seen.set(word, seen.size < MOST_TRIES && !/\d/.test(word) ? correct(word) : word);
      return seen.get(word);
    });
    return ` ${words.join(' ')} `;
  }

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
    enchufes? contactos? tomacorrientes? tomas? apagador(?:es)? interruptor(?:es)? tableros? caja cajas medidor brekera fusibles? focos? bombillas? bombillos?
    lamparas? cordon multiple regleta transformador luz luces clavija extensiones ventilador abanico bateria cargador electric[oa]s? electricidad corriente conectad[oa] enchufad[oa] secadora estufa lavadora`);
  const LINE = any('wires? cables? lines? power_lines? drop conductors? lineas? alambres?');
  const PEOPLE = any(`he she hes shes i im someone somebody dad mom mother father husband wife son daughter kid kids child baby brother sister friend uncle aunt
    neighbor worker coworker electrician guy man woman person dog cat grandma grandpa grandmother grandfather tenant roommate
    papa mama esposo esposa hijo hija nino nina ninos bebe hermano hermana amigo amiga tio tia vecino vecina trabajador senor senora hombre mujer abuelo abuela
    primo prima perro companero instalador electricista muchacho alguien`);

  // ── Step 2: danger on its own terms, checked before anything harmless is taken out ──
  const ALARM = any(`detectors? detectores alarms? alarmas? sensors? sensores monoxide monoxido sirena aparato aparatito`);
  const BATTERY_CHIRP = /(?: low battery | bateria baja | baja (?:de )?bateria | dead battery | new batter(?:y|ies) | swap the batter| change the batter| cambiar(?:le)? la bateria| once a minute| one chirp )/;
  // Checked before anything at all is taken out.
  const FIRST = [
    new RegExp(` ${any('co monoxide monoxido detector alarm alarma')} (?:[^ ]+ ){0,3}(?:says?|reads?|reading|reeding|shows?|showing|at|dice|marca|marcando) (?:[^ ]+ )?\\d{2,} `),
    then(any('hit cut broke drilled punctured nicked ruptured struck severed pegaron pegamos golpearon rompi rompio rompimos rompieron perforo pego golpeo cortaron'), any('gas_line gas_pipe gas_main propane_line gas_meter linea_de_gas linea_del_gas tuberia_de_gas tuberia_del_gas tubo_de_gas tubo_del_gas'), 5),
    then(any('fireplace fire_place stove range dryer grill water_heater generator estufa calentador'), any('leaking_gas smoking sparking exploded tirando_gas'), 2),
    then(any('stuck put pushed jammed poked sticking metio meti mete metiendo'), any('in_the_outlet in_the_socket in_an_outlet in_a_socket into_the_outlet into_the_socket in_the_plug en_el_enchufe en_el_contacto al_enchufe en_el_tomacorriente en_un_enchufe'), 6)
  ];
  const TOGETHER = [
    // An alarm that is sounding. One to buy or fit is not.
    both(ALARM, any(`going_off goin_off goes_off went_off went_of goin_of going_of sounding ringing beeping beeps beep chirping chirpin chirps blaring blares screaming reading reads reeding_\\d+ shows showing
      wont_stop wont_shut wont_quit keeps_going doesnt_stop not_stopping tripped triggered
      pita pitando pito suena sonando sono sonar no_se_calla no_se_calya no_para no_deja marca marcando activo disparo`), 6),
    // A smell, and what it smells of.
    both(any('smells? smelly smelling smelled stinks? stinking odor odors stench whiff fumes huele huelo huelen oliendo olor olores olia oler percibo tufo peste'),
      any(`burn(?:s|t|ed|ing)? fire smoke smoky melt(?:ed|ing|s)? plastic rubber hair wires? wiring electrical electric acrid chemical ozone fish fishy hot scorched singed
        gas propane rotten eggs? sulfur sulphur bad strong weird funny strange awful toxic
        quemad[oa]s? quemazon quemando quemandose chamuscado chamusquina derretid[oa] plastico hule goma cables? humo gas propano podrid[oa]s? huevos? azufre raro feo fuerte fortisimo extrano`), 6),
    // Gas getting out.
    both(any('gas propane propano tuberia tank tanque'), any(`leak leaks leaking leaked escaping hiss hissing blowing_out
      fuga fugas escape escapando escapa saliendo se_sale se_salio left_on is_on_and tirando silbando silbido chifla chiflando rompio rrompio rronpio chillido`), 6),
    then(any('hit cut broke drilled punctured nicked ruptured struck'), any('gas propane'), 4),
    then(any('llave hornilla perilla estufa gas'), 'abiert[oa]s?', 4),
    then('abiert[oa]s?', any('llave gas hornilla'), 3),
    then('sale[n]?', 'gas', 1),
    one(any('left_the_gas_on gas_was_left_on gas_is_on evacuate evacuated evacuating evacuar evacuen evacuaron')),
    // Carbon monoxide: people feel ill, or an engine or grill runs indoors.
    one(any(`dizzy nauseous nauseated lightheaded light_headed woozy fainted fainting passed_out passing_out feel_faint
      maread[oa]s? mareos? nauseas desmayo desmaya desmayad[oa]s? desmayando desmayaron desvanecio`)),
    both(any(`headaches? sick ill weird throwing_up vomiting vomited sleepy drowsy confused vomitando vomito dolor_de_cabeza duele_la_cabeza duele_mucho_la_cabeza zumba_los_oidos sueno enferm[oa]s? somnolient[oa]s?`),
      any(`furnace heater boiler heating generator fumes exhaust detector alarm carbon monoxide everyone everybody we_all
        calentador calefaccion caldera generador detector alarma monoxido todos`), 14),
    both(any('generator generador planta_de_luz planta car_running engine_running motor_running exhaust carro_prendido charcoal grill barbecue bbq carbon_grill asador anafre brasero carbon'),
      any(`inside indoors in_the_garage in_my_garage in_our_garage in_the_basement in_the_house in_my_house in_the_kitchen in_the_living
        adentro dentro into_the_house into_our_house en_el_garaje en_mi_garaje en_el_garage en_la_cochera en_el_sotano en_la_casa en_la_sala en_la_cocina`), 4),
    // Someone is hurt.
    one(any(`unconscious unresponsive not_breathing isnt_breathing cant_breath cant_breathing cant_breathe cannot_breathe stopped_breathing barely_breathing gasping not_moving isnt_moving
      cant_move cannot_move not_responding wont_respond not_respondng wont_wake wont_wake_up not_waking not_wakin wont_answer wont_anser not_answering_us bleeding bleeds bled seizure
      blood bloody no_pulse heart_stopped knocked_out knocked_unconscious collapsed collapse crushed choking paramedics? to_the_hospital needs_a_doctor need_a_doctor hit_his_head hit_her_head hit_my_head
      cant_feel_my cant_feel_his cant_see (?:is|hes|shes)_dying
      ambulance heart_attack electrocut(?:e|ed|ion|ing) burned_(?:my|his|her)_[a-z]+
      inconsciente no_respira no_esta_respirando no_puede_respirar no_reacciona no_responde no_despierta no_se_levanta no_contesta_y no_se_mueve no_se_muebe no_puede_mover no_puede_moverse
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
    both(any('jolt jolts jolted buzz_up bites_you bit_me zap zaps zapped tingle tingles tingling numb threw_him threw_her threw_me knocked_me knocked_him tumbo num'),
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
      haze hazy foggy blue_flash blue_flashes blue_light_in_the flashes_in flash_from haciendo_arcos? hace_arcos? fritura friendo como_que_frie sounds_like_frying frying_(?:noise|sound) sound_of_frying destellos? arcos_azules arco_electrico fogonazos? relampagueo chispea chispeo chicharreando chisporrote[a-z]+`)),
    // Too hot, glowing, or changing colour.
    both(any('glowing glow glows red_hot orange red al_rojo al_rrojo rojo rojo_vivo punto_rojo brillante'),
      any('wire wires wall breaker breakers outlet outlets socket receptacle panel plug coil cord ceiling attic pared techo enchufe cable cables contacto breaker caja apagador vivo'), 5),
    both(any('hot warm swelling swollen bulging hinchada overheating overheated overheats bubbling caliente calientes hirviendo ardiendo arde me_quema quema_al sobrecalentado calentando calienta'),
      any(`outlet outlets socket receptacle panel breaker breakers breaker_box plug switch cord wire wires wall dimmer charger battery bateria cover plate box fuse_box
        enchufe enchufes contacto contactos tomacorriente apagador panel caja cable cables pared extension breaker breakers clavija interruptor`), 7),
    both(any(`turned_brown turned_black turning_black turning_brown is_black went_black gone_black went_soft blackened discolored burn_marks? scorch_marks? black_marks? puso_negr[oa] quedo_negr[oa] esta_negr[oa]
      puso_cafe poniendo_cafe poniendo_negr[oa] hizo_bland[a-z]+ quedo_todo_negro mancha_negra`),
      any('outlets? sockets? plugs? receptacle switch panel cord breaker wall enchufes? contactos? apagador tomacorriente alrededor pared extension cable'), 9),
    both(any('hissing hiss hisses smoldering smouldering smolder puddle'), EQUIPMENT, 6),
    then('makes?', 'fireworks', 1),
    both(any('buzzing buzz buzzes humming hums hum vibrating zumba zumbando zumbido zumban'),
      any('loud loudly really_loud hot warm louder beehive bees hornets fuerte panal caliente smoke outside_the roofline agua water roof meter medidor'), 9),
    // Cables down or in reach.
    then(any('down downed fallen dangling exposed bare frayed snapped severed'), `(?:${any('power electric electrical utility service live overhead')} )?${LINE}`, 1),
    both(LINE, any(`downed fell fallen hanging hangs dangling dangles draped sagging came_loose came_down came_off snapped snapping ripped riped torn frayed whipping
      on_the_ground on_the_grond on_my_roof on_the_road on_the_sidewalk on_my_car on_my_truck on_the_fence touching layin laying lying brushing dug_up on_top_of_(?:my|the|our|a) across_(?:my|the|our)
      tumbo derribo jalo (?:sobre|encima_de)_(?:mi|el|la|un|una|nuestro|nuestra) caid[oa]s? cayo cayeron tirad[oa]s? colgando tocando cuelga cuelgan colgad[oa]s? kolgando arranco arrancad[oa] en_el_suelo en_el_piso reventad[oa] pelad[oa]s? expuest[oa]s? brincando afuera de_fuera`), 6),
    then(LINE, any('is_down are_down down_in down_on down_across down_at down_by down_near down_outside down_after down_behind went_down down_and is_exposed'), 3),
    new RegExp(` ${LINE}(?: [^ ]+){0,2} down $`),
    both(any('hit sliced nicked severed struck dug corto cortaron rompio rompieron pego excavadora excavator backhoe'), any('buried underground enterrad[oa] subterrane[oa]'), 5),
    then(any('hit struck cut dug_up knocked_down crashed_into choco tumbo arranco'), any('power_line power_lines power_pole utility_pole electric_line electrical_line electric_pole buried_line underground_line poste telephone_pole'), 5),
    // Water and electricity.
    both(any(`leak leaks leaking leaked leeked dripping drips dripped flood floods flooded flooding floded spraying sprayin sprays pouring gushing underwater under_water under_watr wet soaked overflowed overflowing
      burst brust spilled spilt splashed derramo derramaron tiraron_agua eche_agua echaron_agua moisture condensation damp standing_in_water water_everywhere water_all_over agua_alrededor (?:centimetros|pulgadas|charco)_de_agua standing_water sitting_in_water filling_up_with water_in water_on water_inside water_into water_behind water_through water_coming water_running water_dripping water_got water_is full_of_water
      inches_of_water in_the_water in_water rain_is_getting rain_getting rain_in rain_coming rain_water with_water submerged siting_in_it sitting_in_it up_to_the
      gotea goteando gotera goteras inundo inundad[oa]s? inundando mojad[oa]s? mojo mojaron entrando_agua entra_agua mete_agua cae_agua cayendo_agua cayo_agua escurre escurriendo chorrea chorreando
      bajo_el_agua debajo_del_agua en_el_agua agua_en agua_al agua_por agua_adentro agua_dentro lleno_de_agua llena_de_agua agua_a charco`),
      EQUIPMENT, 12),
    then(any('llueve lloviendo raining rains'), any('adentro dentro in_the inside into_the'), 1),
    then(any('cant couldnt no'), any('put_it_out put_out_the_fire extinguish apagar_el_fuego lo_podemos_apagar la_podemos_apagar lo_puedo_apagar la_puedo_apagar se_apaga_el_fuego'), 3),
    // Saying so.
    one(any('call_911 called_911 need_911 dial_911 llam[a-z]+_al_911 el_911')),
    then(any('this_is its is have real medical'), 'an? (?:real |huge |big |serious |medical )?emergency', 0),
    then(any('es tengo tenemos hay'), '(?:una )?emergencia', 0),
    /^ (?:please |por favor |plz )?(?:help|ayuda|ayudenme|ayudeme|auxilio|socorro|emergency|emergencia|sos|911|urgente)(?: (?:me|us|please|now|plz|por|favor|ya|help|ayuda))* $/
  ];

  // Things that turn a pair above into an everyday question. Taken out first.
  const ORDINARY = [
    / (?:hot|warm) (?:tubs?|water|wax|glue|shower|dogs?|food|plates?|days?|weather|summer|price|yoga) /g,
    / water (?:heaters?|softeners?|pumps?|features?|features|wells?|tanks?|coolers?|fountains?|company|main|line|lines|bill|proof|resistant|tight|filter|dispenser|valve) /g,
    / (?:calentador(?:es)?|bombas?|tanques?|filtro|llave|toma) (?:de|para|del) (?:el )?agua /g,
    / flood (?:lights?|lamps?|lites?|zone|insurance) /g,
    / wet (?:bars?|rated|location|locations|room) /g,
    / (?:run|drop|fish|pull|bring|route|feed|bury|move|install|extend|add|hang|put|take|bajar|pasar|enterrar|meter|poner|instalar|jalar|quitar|quiten|bring) (?:[^ ]+ ){0,3}(?:wires?|cables?|lines?|power lines?|lineas?) (?:[^ ]+ )?(?:down|for|to|over|under|up|por|para|al|hasta) /g,
    / (?:gas|propane) (?:leak )?(?:line|pipe|dryer|range|stove|grill|generator|fireplace|company|station)s? /g,
    / (?:when|if) (?:one|any|either) (?:[^ ]+ )?(?:goes|go) off (?:they all go off )?/g,
    / (?:which|what) (?:[^ ]+ ){0,4}hot (?:wire|leg|side|conductor) /g,
    / lines? (?:down )?(?:at|on) (?:the |your |my )?(?:bottom|page|form|estimate|invoice|quote|contract) /g,
    / (?:hasnt|havent|didnt|never|doesnt) (?:popped|pop|blown|blew|tripped|sparked|smoked) | (?:proteccion|breakers?|interruptor(?:es)?|contra|detector(?:es)?|fallas?)(?: [^ ]+){0,2} arcos? electricos? /g,
    / (?:one hot (?:outlet|plug)|(?:reading|read|asking|question|questions|rules|learned) about|glow in the dark|hot swappable|hot swap|underwater (?:pool |pond |led )?(?:lights?|lighting|lamps?)|fireworks (?:stand|show|store)|red light camera|orange juice|burnt orange|black friday) /g,
    / shocked (?:at|with|by|how) (?:how|what) /g,
    / dying (?:to|for|light|lights|bulb|battery) /g,
    / no (?:dan|den|da|de) (?:toques?|descargas?|corriente) /g,
    / (?:not|isnt|no) an? (?:[^ ]+ )?emergency | no es (?:una |ninguna |de )?emergencia | not emergency | emergency (?:lights?|lighting|exit|generator|power|backup|fund|rates?|fee|fees|number|contact|ballast|disconnect) | luces de emergencia | luz de emergencia /g
  ];

  // ── Step 3: harmless uses of the words in step 4 ──
  const MADE_OF = '(?:detectors?|detectores|alarms?|alarmas?|sensors?|sensor(?:es)?)';
  const RISK = '(?:smoke|fire|co|carbon|monoxide|gas|heat|combo|combination)';
  const RIESGO = '(?:humos?|gas|monoxido|carbono|incendios?|fuego|calor|co)';
  const LONG_AGO = '(?:(?:years?|months?|summers?|winters?|decades?) (?:ago|back)|last (?:year|summer|winter|fall|spring|month)|back in \\d{4}|in (?:19|20)\\d\\d|hace (?:[^ ]+ )?(?:anos?|mes(?:es)?)|(?:ano|verano|invierno|mes) pasado)';
  const FIRES = '(?:fires?|incendios?|smoke|humo|sparks?|chispas?|explosion|flames|shocked|burned)';
  const HARMLESS = [
    new RegExp(` ${RISK}(?: (?:and|or|y|${RISK.slice(3, -1)})){0,4} (?:detectors?|alarms?|sensors?|units?|testers?) `, 'g'),
    new RegExp(` ${MADE_OF} (?:(?:de|del|contra|para|for|of) )?${RIESGO}(?: (?:de|y|e|o|${RIESGO.slice(3, -1)})){0,4} `, 'g'),
    / fire (?:pits?|places?|woods?|walls?|fighters?|fly|flies|station|stations|house|department|dept|marshals?|marshall|chief|codes?|rated|ratd|rating|stop|stops|stopping|stopped|caulk|caulking|foam|block|blocking|sprinklers?|suppression|inspections?|inspectors?|inspection|insp|escape|doors?|proof|proofing|resistant|resistance|safety|hazards?|risks?|drill|box|boxes|tables?|bowls?|glass|feature|features|watch|truck|exit|season|insurance|dampers?|rings?|retardant|blanket|barrier|sealant|spray|protection|panel|systems?|pump|pole|hydrant|lane|sale|stick|tv|tablet|engine|orange|red|and life|extinguishers?) /g,
    / (?:about )?(?:carbon )?monoxide (?:rules?|codes?|clearances?|requirements?|laws?|safety|poisoning rules) /g,
    / (?:fire|smoke) alarm | (?:price|bill|cost|quote|estimate|total)s? (?:is|was|are|were) (?:[^ ]+ )?shocking /g,
    / (?:prevent|prevents|preventing|avoid|against|for|about|rules on|in case of|risk of|danger of|worried about|cause|causes|start|starts) (?:a |an |any |house |electrical |another |la |el )*(?:fires?|shocks?|explosions?|sparks?) /g,
    / (?:to|we|i|you|they|can|cant|wont|will|would|doesnt|didnt|dont|does|not|it|and|then|never|always|just|please|generator|gen|unit|he|she|when|before|lets|if|should|could) fires? (?:it |her |them |this |that |the [^ ]+ |my [^ ]+ |our [^ ]+ )?(?:right |back )?up /g,
    /^ (?:hi |hello |hey |please )?fires? (?:it |them )?up (?:the|my|our|a|an|this) /g,
    new RegExp(` ${FIRES}(?= (?:[^ ]+ ){0,8}${LONG_AGO})`, 'g'),
    new RegExp(` ${LONG_AGO}(?: [^ ]+){0,8} ${FIRES} `, 'g'),
    / (?:contra|al|a prueba de|anti|antes del|retardante de|riesgo de|riesgos de|en caso de|prevenir|evitar|prevencion de|puerta de|seguro de|seguro contra|codigo de|marca con riesgo de) (?:el |los |un )?(?:fuego|incendios?|chispas?|explosion|explosiones|humo) /g,
    / (?:pozo|mesa|hoyo|fuente) (?:de|para) (?:el )?(?:fuego|fogata) /g,
    / smoke (?:machines?|shop|house|free|tests?|testing|glass|gray|grey|hoods?|signals?|evac|exhaust|color|colored|tint|tinted|rings?|wood|meat|ribs|brisket) /g,
    / (?:no|stop|quit|clears?|clear out|vents?|removes?|exhausts?|for|liquid|fog and) smok(?:e|ing) | smoke when i | smoking (?:area|section|meat|ribs|deal|room|porch|patio|lounge|jacket) /g,
    / smoked (?:glass|pendants?|meats?|brisket|acrylic|mirror|bulbs?|lamp|shade|shades|salmon|globes?) /g,
    / (?:extractor(?:es)?|campanas?|salida|ducto|maquinas?|ventilador) (?:de|para|del) (?:el |los )?humos? | humo de (?:la parrilla|cocinar|la carne|cigarro|lena) /g,
    / spark ?plugs? | sparkplugs? | spark (?:arrestor|gap) /g,
    / shock(?:s)? (?:proof|protection|protector|protected|absorbers?|hazards?|resistant|safe) | (?:sticker|price|culture) shock(?:ed)? | (?:en|quede en|quedo en) shock (?:con|por|de) | shock when i (?:saw|got|heard|opened|read) | shocked (?:at|by|about) (?:the |your |that |how )?(?:price|cost|quote|bill|total|estimate|much|low|high|good|cheap) /g,
    / (?:cant|cannot|dont|doesnt|wont|not|never|nobody|no one|without|avoid|prevent) (?:[^ ]+ ){0,2}(?:gets? |getting |be |being )?(?:shocked|shocks?|electrocuted|burned) /g,
    / no (?:dan|den|da|de|den) (?:toques?|descargas?) | (?:para que|que) no (?:[^ ]+ ){0,3}(?:toques?|descargas?|electrocuten?|quemen?) /g,
    / explosion ?proof | explosionproof | a prueba de explosion(?:es)? /g,
    / burn in | burnin | (?:wood|pellet|oil|gas|clean|slow|coal) (?:burning|burn|burner|fired) | burn(?:s|ed|ing|t)? (?:through|wood|fuel|oil|gas|propane|energy|money|calories|barrel|pile|ban|orange|time|sienna|umber|toast|dinner|coffee) /g,
    / (?:lights?|lites?|lamps?|bulbs?|lanterns?) (?:that |which )?looks? like (?:real )?flames? | burning (?:all (?:day|night)|24) | sparked (?:an?|my|our|some|the) (?:idea|interest|thought|conversation|debate)s? /g,
    / flames? (?:look|effect|style|less|retardant|resistant|tip|bulbs?|shaped|like|flicker|flickering|lamps?|lights?|lites?|sconces?|led) | (?:fake|faux|led|electric|no|artificial|flicker|flickering) (?:[^ ]+ )?flames? /g,
    / (?:efecto|estilo|forma|tipo|luz) (?:de )?(?:flamas?|llamas?|fuego|velas?) /g,
    / (?:me|nos|le|les|te|si|cuando|tu|se|lo|ya|no|quien|como|te) llamas? /g,
    / (?:ice|snow|roof|gutter|candle|wax) melt(?:ing|ers?|s)? | melt(?:s|ing|ed)? (?:the |all |any |off )?(?:the )?(?:ice|snow|wax|chocolate|cheese) | tuna melts? /g
  ];
  const DEAD_BULB = /(?: burn(?:ed|t) out | burnout | (?:focos?|bombill[oa]s?|lamparas?|luz|luces|led|leds|fusibles?|motor|resistencia|balastros?)(?: [^ ]+){0,3} quemad[oa]s? | quemad[oa]s? (?:[^ ]+ )?(?:focos?|bombill[oa]s?|lamparas?|luces) | quemo (?:el|un|la) (?:foco|bombillo|bombilla|lampara) )/g;
  const HAS_BULB = one(any('bulbs? lights? lites? lamps? leds? sconces? fixtures? element motor ballast lightbulbs? chandelier focos? bombill[oa]s? lamparas? luz luces'));

  // ── Step 4: words that are danger by themselves once the harmless uses are gone ──
  const ALONE = [
    one('(?:smok(?:e|es|ed|ey|y|ing)|fires?|flam(?:e|es|ing)|burn(?:s|ing|ed|t)|burn marks?|smolder(?:ing|s)?|smoulder(?:ing|s)?|scorch(?:ed|ing|es)?|charred|singed|ablaze|blaze|inferno|alight|ignit(?:ed|ing|es)|engulfed)'),
    one('(?:spark(?:s|ed|y|ing)|melt(?:s|ed|ing)|explod(?:e|es|ed|ing)|erupted|explosions?|carbon monoxide|monoxide|monoxido)'),
    then('spark', any('from in at when came coming flew out'), 3),
    then(any('a the big huge little saw see'), 'spark', 2),
    one('(?:shock(?:s|ed|ing)?|electrocut[a-z]+|zapped)'),
    one('(?:humos?|humitos?|humead?[a-z]*|fuegos?|incendios?|incendi[a-z]+|lumbre|chispas?|chispaz[oa]s?|chispe[a-z]+|quemando(?:se)?|quemandose|quemad[oa]s?|se quemo|se quema|quemazon|chamuscad[oa]s?|chamusquina)'),
    one('(?:derriti[a-z]+|derreti[a-z]+|derrite[a-z]*|explot(?!acion)[a-z]+|explosion|explosiones|estall[a-z]+|corrientazos?|se electrocut[a-z]+)'),
    then(any('en hay con salen saliendo sale veo vi unas las tiene echa echando'), '(?:llamas|flamas)', 2),
    then('(?:llamas|flamas)', any('en saliendo por adentro dentro del de salen'), 1),
    then('se (?:esta )?(?:prendio|encendio|prendiendo|prende)', any('panel caja enchufe contacto cable cortina casa garaje pared techo carro medidor apagador breaker fuego solo sola arbol sillon cama colchon sofa alfombra cocina cuarto extension calentador horno'), 3),
    /^ live wires? | (?:touch(?:ed|ing)?|exposed|bare|a|is|has) live (?:wires?|cables?|outlet) | live (?:wires?|cables?) (?:on|in|hanging|outside|down|near|by|exposed|sticking|at) /
  ];

  function looksLikeEmergency(value) {
    let text = normalize(value);
    if (text.length < 4) return false;
    const strip = (patterns) => {
      // Twice, because two harmless uses side by side share the space between them.
      for (let round = 0; round < 2; round += 1) for (const pattern of patterns) text = text.replace(pattern, '  ').replace(/ {2,}/g, ' ');
    };
    if (FIRST.some((pattern) => pattern.test(text))) return true;
    strip(ORDINARY);
    const lowBattery = BATTERY_CHIRP.test(text);
    if (TOGETHER.some((pattern, index) => !(index === 0 && lowBattery) && pattern.test(text))) return true;
    if (HAS_BULB.test(text)) strip([DEAD_BULB]);
    strip(HARMLESS);
    return ALONE.some((pattern) => pattern.test(text));
  }

  globalThis.PHOENIX_DANGER = Object.freeze({ looksLikeEmergency, normalize, DANGER_LINE, SAFETY_FIRST });
}());
