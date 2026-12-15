const stages = [
  ["Payment confirmed", "Client A pays for revision 1 of the report."],
  ["Delivery interrupted", "The connection drops. The download link expires."],
  ["Same buyer, new client", "Client B authenticates and requests revision 1."],
  ["Report recovered", "The file matches the original. One charge, one task."]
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
  next.setAttribute("aria-label", last ? "Restart example" : "Show next step");
  next.firstElementChild.textContent = last ? "↻" : "→";
});
