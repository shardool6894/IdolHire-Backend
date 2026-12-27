// Usage: npm run seed
// Adds (or refreshes) the starter question sequences recruiters pick from.
require("dotenv").config();
const mongoose = require("mongoose");
const QuestionSequence = require("../models/questionSequence");
const { AI_SPLIT, validateAiSplit } = require("../config/interviewTypes");
const { codingSequences } = require("./codingProblems");

const q = (prompt, guidance) => ({ prompt, guidance });

// Multiple-choice question: `options` in display order, `correct` is the 0-based index of the right one,
// `topic` is the section shown to recruiters, `why` is the recruiter-only explanation.
const mcq = (topic, prompt, options, correct, why) => {
  if (!Number.isInteger(correct) || correct < 0 || correct >= options.length) {
    throw new Error(`Bad correct index for: ${prompt}`);
  }
  return { axis: topic, prompt, options, correctIndex: correct, guidance: why };
};

const sequences = [
  // --- NON-SDE SEQUENCE ---
  {
    name: "Robotic Welding Cell",
    domain: "Manufacturing", // Strictly tags this for Non-SDE
    sourceMaterial: [
      "Gas metal arc welding, often called MIG welding, feeds a continuous consumable wire electrode through a torch while shielding gas flows around the arc and the weld pool. In a robotic cell the robot moves the torch along a programmed path, while the power source controls wire feed speed and voltage.",
      "Shielding gas protects the molten weld pool from oxygen, nitrogen and moisture in the surrounding air. The gas composition influences arc stability, spatter, how metal transfers across the arc, how deeply the weld penetrates and how the finished bead looks.",
      "Metal transfer mode describes how filler metal moves across the arc to the weld pool. In short circuit transfer the wire repeatedly touches the pool. In spray transfer a steady stream of fine droplets crosses the arc. Pulsed transfer alternates between a high and a low current.",
      "Porosity means gas pockets trapped inside solidified weld metal. It weakens the weld and is usually found by visual inspection, radiography or ultrasonic testing.",
      "Heat input is the energy delivered to the work per unit length of weld. It depends on current, voltage and travel speed, and it affects penetration, bead shape, distortion and the properties of the heat affected zone.",
      "A weave pattern moves the torch from side to side while travelling, which makes a wider bead. A stringer bead is a narrow pass made without side to side motion. Thick joints are often built up from several passes laid on top of or beside each other, with the interpass temperature kept within a limit.",
      "Fit-up describes how well the parts line up before welding, including the root gap between them. A fixture holds the parts in position. A welding procedure specification, or WPS, records the parameters that have been qualified for a particular weld.",
      "A macro etch is a way of examining a polished and etched cross section of a weld to see its penetration, fusion and bead profile. Destructive tests such as bend tests and non destructive tests such as dye penetrant are used to check weld quality.",
    ].join("\n\n"),
    // 10 questions: Part 1 (Q1-Q5) has NO AI help, Part 2 (Q6-Q10) has AI help.
    // `questions` + `extraQuestions` are the pool; noAiOrder / aiOrder pick indices into it (see build step below).
    noAiOrder: [0, 1, 5, 6, 7],
    aiOrder: [2, 3, 4, 8, 9],
    extraQuestions: [
      q(
        "Define heat input in arc welding. Which process parameters determine it, and how would raising or lowering each one change the bead and the heat affected zone?",
        "Heat input = (voltage x current x 60) / (travel speed x 1000) in kJ/mm, times process efficiency. Higher current/voltage or slower travel raises it: wider bead, deeper penetration, bigger HAZ, more distortion, possible loss of toughness. Lower heat input risks lack of fusion and fast cooling. Credit linking it to interpass limits."
      ),
      q(
        "What is a welding procedure specification (WPS), and why must a robotic weld program stay within it? What would you do if production needs a parameter outside the qualified range?",
        "A WPS records qualified parameters (process, gas, wire, current/voltage ranges, travel speed, preheat, interpass) backed by a procedure qualification record. Programs outside it are unqualified welds. Correct response: don't change unilaterally; request a requalification or new WPS, trial welds and testing, approval by the responsible welding engineer."
      ),
      q(
        "Before a technician enters a robotic welding cell to troubleshoot a fault, which safeguards and procedures must be in place, and why?",
        "Lockout/tagout of robot and power source, stopping stored energy, safety interlocks/light curtains/fence not bypassed, a safe teach-pendant procedure, PPE (shade-rated eye protection, flame-resistant clothing, gloves), fume extraction and ventilation, hot-metal and UV hazards, gas cylinder security. Credit stating a clear order of steps."
      ),
      q(
        "Design a quality-assurance plan for structural beams welded in this cell. Which inspections would you do on every part, which by sampling, and which only during setup or qualification?",
        "Every part: visual inspection and dimensional/gauge checks, with parameter and traceability logging. Sampling: dye penetrant or magnetic particle, with a frequency based on risk. Setup/qualification and periodic audits: macro-etch, bend tests, radiography/ultrasonic testing. Credit tying frequency to the customer code, failure consequence and process capability."
      ),
      q(
        "The cell takes 4 minutes per part and the arc is on only about 35% of that time. Propose three changes to raise arc-on time, and say what you would measure to confirm each helped.",
        "Candidates: shorten non-weld robot travel/air moves, dual-station fixture so loading overlaps welding, faster clamping, fewer torch cleaning/tip changes via better consumables, optimized weld sequence. Measures: arc-on percentage, cycle time per part, first-pass yield, downtime logs. Credit not trading away quality for speed."
      ),
    ],
    questions: [
      q(
        "You're programming a robotic GMAW (MIG) cell to weld carbon-steel structural beams. Recommend a baseline shielding gas and justify it in terms of arc behavior and bead quality.",
        "Argon-rich mixes (e.g. 75-90% Ar / 10-25% CO2) are the usual baseline: stable arc, low spatter, good wetting and a flatter bead. 100% CO2 is cheaper with deeper penetration but a harsher arc and more spatter. Credit tying the choice to transfer mode (short-circuit vs spray) and cleanup cost."
      ),
      q(
        "Weld porosity starts appearing partway through a shift on a robotic cell that was producing clean welds. List the first things you'd check, in order, and why.",
        "Shielding gas first (flow rate, leaks, hoses, regulator/solenoid, drafts), then nozzle condition and spatter buildup, contact tip and wire feed, base-material contamination (oil, rust, mill scale), moisture in wire or gas. Credit a logical order from cheapest/fastest check to most disruptive."
      ),
      q(
        "For a thick-section fillet joint, how would you decide between a weave pattern and multiple stringer passes, and what would you change in the robot program to implement your choice?",
        "Heat input and interpass temperature control, distortion, fusion at the toe/root, joint size and position. Program levers: weave amplitude/frequency/dwell, travel speed, work and travel angles, start/end offsets, pass sequence."
      ),
      q(
        "Parts reach the cell with inconsistent fit-up: the root gap varies between 1 and 3 mm. How would you make the process tolerant of this?",
        "Sensing options (touch sensing, laser seam tracking, through-arc tracking), adaptive parameters or fill strategy based on measured gap, better fixturing, and raising the issue upstream with whoever produces the parts. Credit weighing cost and complexity."
      ),
      q(
        "A colleague proposes raising travel speed by 25% to increase throughput. What effects would you expect on penetration and bead profile, and how would you validate the change before releasing it?",
        "Lower heat input per length: shallower penetration, narrower bead, higher risk of undercut, humping or lack of fusion unless wire feed and voltage are rebalanced. Validation: trial welds, macro-etch or cross-section, destructive/NDT testing against the qualified procedure, and a small controlled lot before release."
      ),
    ],
  },
  
  // --- NON-SDE SEQUENCE: general manufacturing ---
  {
    name: "Manufacturing Sciences",
    domain: "Manufacturing",
    sourceMaterial: [
      "Casting pours molten metal into a mould where it solidifies. Metals shrink as they cool, so risers feed extra metal to thick sections. Common defects are shrinkage cavities, porosity, misruns and cold shuts.",
      "Forming changes shape by plastic deformation without removing material. Hot working happens above the recrystallisation temperature and cold working below it. Cold working raises strength through strain hardening and lowers ductility.",
      "Machining removes material as chips. Cutting speed, feed and depth of cut set the material removal rate, surface finish and tool wear. Taylor's tool life equation relates cutting speed and tool life as V times T to the power n equals a constant.",
      "A tolerance is the permitted variation of a dimension. A fit between a shaft and a hole may be a clearance, transition or interference fit. Process capability compares the spread of a process with the width of its tolerance.",
      "Heat treatment changes properties through controlled heating and cooling. Annealing softens, quenching hardens steel and tempering restores toughness after quenching.",
      "Lean manufacturing reduces waste such as waiting, excess inventory, unnecessary movement, overproduction and defects. Root cause analysis looks for the underlying reason a problem happens.",
    ].join("\n\n"),
    noAiOrder: [0, 1, 2, 3, 4],
    aiOrder: [5, 6, 7, 8, 9],
    extraQuestions: [],
    questions: [
      q(
        "Compare hot working and cold working of metals. When would you choose each?",
        "Hot working is above the recrystallisation temperature: lower forces, large deformation, poorer finish and tolerance, scale. Cold working is below it: better finish and accuracy, strain hardening raises strength and lowers ductility, may need annealing. Credit a choice tied to part size, accuracy and properties."
      ),
      q(
        "A casting shows a cavity in its thickest section. What is the likely cause and how would you prevent it?",
        "Shrinkage cavity: the thick section freezes last without liquid feed. Fixes: riser placed and sized to stay molten longer, directional solidification, chills, more even section thickness, pouring temperature control. Credit telling it apart from gas porosity (smooth round voids)."
      ),
      q(
        "How do cutting speed, feed and depth of cut each affect tool life and surface finish in turning?",
        "Speed affects tool life most (temperature; Taylor VT^n = C), then feed, then depth of cut. Feed and nose radius dominate finish (roughness rises with feed squared). Very low speed can cause built-up edge. Credit the ordering and the reason."
      ),
      q(
        "Explain clearance, transition and interference fits, with one real use of each.",
        "Clearance: always a gap (rotating shaft in a journal bearing). Interference: always overlap, pressed or shrunk (bearing outer race in a housing, gear on a shaft). Transition: either, for accurate location that can still be taken apart (locating dowel or spigot)."
      ),
      q(
        "Why is steel tempered after quenching, and what happens if this step is skipped?",
        "Quenching forms hard, brittle martensite with high residual stress. Tempering below the lower critical temperature relieves stress and trades some hardness for toughness. Skipping it risks cracking and brittle failure in service. Higher tempering temperature gives lower hardness, more toughness."
      ),
      q(
        "A machined diameter is drifting toward its upper limit over a shift. How would you investigate and correct it?",
        "Check measurement first (gauge, temperature), then tool wear, thermal growth of machine or part, offsets, workholding and material. Use a control chart to see the trend; correct with offset or tool change on a rule. Credit a logical order and preventing recurrence."
      ),
      q(
        "A bracket can be made by casting, forging or machining from bar. How would you choose for 50 parts and for 50,000 parts?",
        "Weigh tooling cost against unit cost, material waste, strength (grain flow in forging), tolerance, finish and lead time. 50 parts: machining, maybe sand casting, little tooling. 50,000: forging or die/investment casting with finish machining. Credit a break-even argument."
      ),
      q(
        "A process has a Cp of 1.5 but a Cpk of 0.8. What does this tell you and what would you do?",
        "The spread is narrow enough for the tolerance but the mean is off centre, so parts near one limit fall outside. Re-centre the process (offset, setup) before trying to reduce variation; confirm stability with a control chart, then recheck capability."
      ),
      q(
        "A line has one slow station that limits output. Propose how to raise throughput and how you would prove it worked.",
        "Identify the bottleneck by cycle times and waiting stock; reduce its changeover and downtime, move work to other stations, never starve it, add capacity last. Measure throughput, work in progress, cycle time and first-pass yield before and after."
      ),
      q(
        "A part that passed inspection keeps cracking in service. How would you find the root cause?",
        "Examine the fracture surface (fatigue marks, brittle or ductile), verify material and heat treatment, check stress raisers, surface finish, residual stress and actual service loads; review the drawing and what inspection does not check. Test a hypothesis before changing the process."
      ),
    ],
  },

  // --- APTITUDE SEQUENCE (multiple choice, auto-graded, no Helper) ---
  {
    name: "Aptitude: Quantitative, Logical & Verbal",
    domain: "Aptitude",
    questions: [
      mcq(
        "Quantitative",
        "A train 150 m long runs at 54 km/h. How long does it take to cross a signal pole?",
        ["8 seconds", "10 seconds", "12 seconds", "15 seconds"],
        1,
        "54 km/h = 54 x 5/18 = 15 m/s. Time = distance / speed = 150 / 15 = 10 seconds."
      ),
      mcq(
        "Quantitative",
        "12 workers finish a job in 15 days. At the same rate, how many days would 20 workers take?",
        ["8 days", "10 days", "9 days", "12 days"],
        2,
        "Total work = 12 x 15 = 180 worker-days. With 20 workers: 180 / 20 = 9 days."
      ),
      mcq(
        "Quantitative",
        "The price of an item is increased by 20% and then the new price is decreased by 20%. What is the net change from the original price?",
        ["No change", "4% increase", "2% decrease", "4% decrease"],
        3,
        "1.20 x 0.80 = 0.96 of the original price, so a 4% decrease."
      ),
      mcq(
        "Quantitative",
        "The average of five numbers is 24. If one of them, 30, is removed, what is the average of the remaining four?",
        ["22.5", "22", "23", "23.5"],
        0,
        "Sum of five = 5 x 24 = 120. Remaining sum = 120 - 30 = 90. Average = 90 / 4 = 22.5."
      ),
      mcq(
        "Logical reasoning",
        "What comes next in the series 2, 6, 12, 20, 30, ... ?",
        ["40", "44", "42", "48"],
        2,
        "The differences are 4, 6, 8, 10, so the next difference is 12: 30 + 12 = 42. (The terms are n x (n + 1).)"
      ),
      mcq(
        "Logical reasoning",
        "All engineers are graduates. Some graduates are athletes. Which conclusion definitely follows?",
        [
          "Some engineers are athletes",
          "All athletes are graduates",
          "Some graduates are not engineers",
          "None of the other three must be true",
        ],
        3,
        "The two statements leave room for every engineer to be a non-athlete, for athletes who are not graduates, and for every graduate to be an engineer, so none of the first three is guaranteed."
      ),
      mcq(
        "Logical reasoning",
        "In a certain code, CAT is written as 3120 (C = 3, A = 1, T = 20). How is DOG written in that code?",
        ["4157", "4177", "5147", "4158"],
        0,
        "Each letter becomes its position in the alphabet: D = 4, O = 15, G = 7, so 4 15 7 = 4157."
      ),
      mcq(
        "Logical reasoning",
        "Ravi walks 5 km north, turns right and walks 3 km, then turns right again and walks 5 km. How far is he from his starting point?",
        ["5 km", "3 km", "8 km", "13 km"],
        1,
        "North 5, east 3, then south 5 brings him back level with the start but 3 km to the east: 3 km."
      ),
      mcq(
        "Verbal",
        "Choose the word closest in meaning to EPHEMERAL.",
        ["Eternal", "Fragile", "Short-lived", "Ordinary"],
        2,
        "Ephemeral means lasting a very short time."
      ),
      mcq(
        "Verbal",
        "Choose the correct option to complete the sentence: Neither the manager nor the engineers ___ present at the meeting.",
        ["was", "is", "were", "has been"],
        2,
        "With 'neither ... nor' the verb agrees with the nearer subject, 'engineers', which is plural: 'were'."
      ),
    ],
  },

];

// Test-case based coding sequences. They reuse the DSA sequence's neutral background notes for the Helper.
const dsaNotes = sequences.find((s) => s.name === "SDE: Data Structures & Algorithms")?.sourceMaterial;
sequences.push(...codingSequences(dsaNotes));

// Turns `questions` + `extraQuestions` into the final ordered list for SDE / Non-SDE sequences:
// Part 1 (no AI) first, then Part 2 (AI help), each question tagged with an explicit `aiAllowed`.
function buildAiSplit(s) {
  if (!s.noAiOrder) return s;
  const pool = [...s.questions, ...s.extraQuestions];
  const { noAiOrder, aiOrder, extraQuestions, ...rest } = s;
  const questions = [
    ...noAiOrder.map((i) => ({ ...pool[i], aiAllowed: false })),
    ...aiOrder.map((i) => ({ ...pool[i], aiAllowed: true })),
  ];
  const problem = validateAiSplit(questions);
  if (problem || noAiOrder.length !== AI_SPLIT.noAi || new Set([...noAiOrder, ...aiOrder]).size !== pool.length) {
    throw new Error(`Bad AI split for "${s.name}": ${problem || "every question must be used exactly once"}`);
  }
  return { ...rest, questions };
}

// Old web-dev sequences. They are moved to the "General" domain, which no interview type can select,
// so recruiters stop seeing them but nothing is deleted. Assessments already built on them will refuse
// new candidates (joinAssessment returns 409); `npm run audit -- --close` closes those assessments.
const RETIRED = ["Full-Stack Web Architecture", "JavaScript Fundamentals", "React Basics", "Web Debugging Scenarios"];

async function main() {
  if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is not set");
  await mongoose.connect(process.env.MONGODB_URI);

  const retired = await QuestionSequence.updateMany({ name: { $in: RETIRED } }, { $set: { domain: "General" } });
  if (retired.modifiedCount) console.log(`Retired ${retired.modifiedCount} web-dev sequence(s) (domain set to General)`);

  for (const raw of sequences) {
    const s = buildAiSplit(raw);
    // Upsert will overwrite the old mislabeled database objects with the correct domains
    await QuestionSequence.findOneAndUpdate({ name: s.name }, s, { upsert: true, runValidators: true });
    const noAi = s.questions.filter((x) => x.aiAllowed === false).length;
    const withAi = s.questions.filter((x) => x.aiAllowed === true).length;
    console.log(`Seeded "${s.name}" (${s.questions.length} stages${s.domain === "Aptitude" ? "" : `: ${noAi} no-AI + ${withAi} AI`}) [Domain: ${s.domain}]`);
  }
  await mongoose.connection.close();
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});