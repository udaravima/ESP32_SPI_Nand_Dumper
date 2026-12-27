// The Add chip form: filling it, showing problems, and handing back a chip object
// (see custom_chip.js). Storing and arming the chip is up to the caller.
import { checkChip, chipWarnings, describeSize, parseId } from "./custom_chip.js";

const $ = (id) => document.getElementById(id);
const SIZES = ["main_size", "spare_size", "pages_per_block", "total_blocks"];
const FIELDS = ["name", "id", ...SIZES, "planes", "vcc_mv", "profile", "datasheet"];
const input = (field) => $(`cf-${field}`);
const idText = (id) => id.map((b) => b.toString(16).toUpperCase().padStart(2, "0")).join(" ");

/**
 * @param templates     vendor rules from the catalog
 * @param nameProblem   (name, editing) => message if the name can't be used, or ""
 * @param findHeldBack  (id) => held-back catalog entry with that ID, or undefined
 * @param readLayout    async () => sizes read from the connected chip
 * @param save          async (chip, { editing, arm }) => message if something went wrong, or ""
 */
export function createChipForm({ templates, nameProblem, findHeldBack, readLayout, save }) {
  const dialog = $("add-chip-dialog");
  let editing = ""; // name of the saved chip this form changes, "" for a new one
  let boardReady = false;

  const rules = Object.entries(templates).sort(([, a], [, b]) => b.raw_only - a.raw_only);
  for (const [profile, template] of rules) {
    const label = template.raw_only ? template.rule : `${profile}: ${template.rule}`;
    input("profile").add(new Option(label, profile));
  }
  for (const field of FIELDS) {
    const box = input(field).closest(".field");
    const message = document.createElement("p");
    message.className = "field-error";
    message.id = `cf-${field}-error`;
    message.hidden = true;
    box.append(message);
    input(field).setAttribute("aria-describedby", message.id);
  }

  function showProblem(field, message) {
    const el = $(`cf-${field}-error`);
    el.textContent = message;
    el.hidden = !message;
    if (message) input(field).setAttribute("aria-invalid", "true");
    else input(field).removeAttribute("aria-invalid");
  }

  function showError(message) {
    $("cf-error").textContent = message;
    $("cf-error").hidden = !message;
  }

  function read() {
    const num = (field) => Number(input(field).value); // an empty box counts as 0
    const vcc = input("vcc_mv").value;
    return {
      name: input("name").value.trim(),
      id: parseId(input("id").value),
      page_size: num("main_size") + num("spare_size"),
      spare_size: num("spare_size"),
      pages_per_block: num("pages_per_block"),
      total_blocks: num("total_blocks"),
      planes: num("planes"),
      vcc_mv: vcc === "unknown" ? null : vcc ? Number(vcc) : undefined,
      profile: input("profile").value,
      datasheet: input("datasheet").value.trim(),
    };
  }

  function refresh() {
    const chip = read();
    $("cf-size").textContent = describeSize(chip);
    const warnings = chipWarnings(chip);
    const held = chip.id.length >= 2 && findHeldBack(chip.id);
    if (held) warnings.unshift(`This is the ID of ${held.name}, which we held back: ${held.reason}.`);
    $("cf-warnings").replaceChildren(...warnings.map((text) => {
      const li = document.createElement("li");
      li.textContent = text;
      return li;
    }));
    $("cf-warnings").hidden = !warnings.length;
    $("btn-chip-save-arm").disabled = !boardReady || chip.vcc_mv === null;
  }

  function setSizes(sizes) {
    for (const field of SIZES) {
      input(field).value = sizes[field] ?? "";
      showProblem(field, "");
    }
    refresh();
  }

  async function submit(arm) {
    showError("");
    const chip = read();
    const problems = checkChip(chip, templates);
    const taken = chip.name && nameProblem(chip.name, editing);
    if (taken) problems.push({ field: "name", message: taken });
    FIELDS.forEach((field) => {
      const found = problems.find((p) => p.field === field);
      showProblem(field, found ? found.message : "");
    });
    const first = FIELDS.find((field) => problems.some((p) => p.field === field));
    if (first) {
      input(first).focus();
      return;
    }
    const failure = await save(chip, { editing, arm });
    editing = chip.name; // saved now, so pressing Save again changes this chip
    showError(failure);
    if (!failure) dialog.close();
  }

  $("add-chip-form").addEventListener("input", (e) => {
    showProblem(e.target.id.replace("cf-", ""), "");
    refresh();
  });
  $("add-chip-form").addEventListener("submit", (e) => {
    e.preventDefault();
    submit(false);
  });
  $("btn-chip-save-arm").addEventListener("click", () => submit(true));
  $("btn-read-layout").addEventListener("click", async () => {
    showError("");
    try {
      setSizes(await readLayout());
    } catch (err) {
      showError(`Could not read the layout: ${err.message}`);
    }
  });

  return {
    /** Opens the form with the known values of `chip` filled in. */
    open({ chip = {}, note = "", edit = false, canReadLayout = false } = {}) {
      editing = edit ? chip.name : "";
      $("add-chip-title").textContent = edit ? "Edit chip" : "Add chip";
      $("cf-note").textContent = note;
      $("cf-note").hidden = !note;
      showError("");
      for (const field of FIELDS) showProblem(field, "");
      input("name").value = chip.name ?? "";
      input("id").value = idText(chip.id ?? []);
      input("planes").value = chip.planes ?? "";
      input("vcc_mv").value = chip.vcc_mv === null ? "unknown" : chip.vcc_mv ?? "";
      input("profile").value = chip.profile ?? rules[0][0];
      input("datasheet").value = chip.datasheet ?? "";
      $("btn-read-layout").hidden = !canReadLayout;
      setSizes({
        ...chip,
        main_size: chip.page_size && chip.spare_size ? chip.page_size - chip.spare_size : undefined,
      });
      dialog.showModal();
    },
    close: () => dialog.close(),
    setBoardReady(ready) {
      boardReady = ready;
      $("btn-read-layout").disabled = !ready;
      refresh();
    },
  };
}
