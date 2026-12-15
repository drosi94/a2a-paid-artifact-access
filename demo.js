const stages = [
  ["Agreement saved", "Client A saves the report fingerprint and access terms."],
  ["Connection lost", "The seller records payment. The reply never arrives."],
  ["Same buyer, new client", "An hour later, Client B signs in and uses the saved URL."],
  ["Original report verified", "The bytes match. No second charge or new task."]
];
let position = 0;
const next = document.getElementById("next");
next.addEventListener("click", () => {
  position = (position + 1) % stages.length;
  const last = position === stages.length - 1;
  document.getElementById("demo").dataset.state = String(position);
  document.getElementById("stage").textContent = stages[position][0];
  document.getElementById("detail").textContent = stages[position][1];
  document.getElementById("step").textContent = "0" + (position + 1) + " / 04";
  document.getElementById("count").textContent = position === 0 ? "TERMS SAVED" : "1 PAYMENT";
  next.setAttribute("aria-label", last ? "Restart example" : "Show next step");
  next.firstElementChild.textContent = last ? "↻" : "→";
});
