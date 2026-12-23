/-!
# Merging two edits of one base

Models `merge_changes` and `apply_changes` in `crates/tansu-note-core/src/merge.rs`. Text is a list
of units of any type; a change replaces the base units from `start` up to `stop` with `text`.

The diff that produces the changes is not modelled. The Rust tests check that a diff applied to its
base gives the edited text and that its changes are `Separated`.
-/

namespace TansuFormal.Merge

structure Change (α : Type) where
  start : Nat
  stop : Nat
  text : List α
deriving DecidableEq

variable {α : Type}

/-- At least one unit of the base stays between the two changes. -/
def Before (a b : Change α) : Prop := a.stop < b.start

instance (a b : Change α) : Decidable (Before a b) := inferInstanceAs (Decidable (_ < _))

/-- The changes of one edit: in order, each covering a range, with kept text between them. -/
def Separated (cs : List (Change α)) : Prop :=
  cs.Pairwise Before ∧ ∀ c ∈ cs, c.start ≤ c.stop

/-- Two changes that a merge must not combine: different, and overlapping or adjoining. -/
def Clash (a b : Change α) : Prop := a ≠ b ∧ ¬ Before a b ∧ ¬ Before b a

def merge [DecidableEq α] : List (Change α) → List (Change α) → Option (List (Change α))
  | [], ts => some ts
  | os, [] => some os
  | o :: os, t :: ts =>
    if o = t then (merge os ts).map (o :: ·)
    else if Before o t then (merge os (t :: ts)).map (o :: ·)
    else if Before t o then (merge (o :: os) ts).map (t :: ·)
    else none
termination_by os ts => os.length + ts.length

def applyFrom (base : List α) : Nat → List (Change α) → List α
  | copied, [] => base.drop copied
  | copied, c :: cs => (base.drop copied).take (c.start - copied) ++ c.text ++ applyFrom base c.stop cs

def apply (base : List α) (cs : List (Change α)) : List α := applyFrom base 0 cs

theorem Separated.tail {c : Change α} {cs : List (Change α)} (h : Separated (c :: cs)) :
    Separated cs :=
  ⟨(List.pairwise_cons.mp h.1).2, fun d hd => h.2 d (List.mem_cons_of_mem _ hd)⟩

theorem Before.trans {a b c : Change α} (hb : b.start ≤ b.stop) (h₁ : Before a b) (h₂ : Before b c) :
    Before a c := by
  unfold Before at *; omega

theorem Before.asymm {a b : Change α} (ha : a.start ≤ a.stop) (hb : b.start ≤ b.stop)
    (h : Before a b) : ¬ Before b a := by
  unfold Before at *; omega

theorem Separated.head_before {c : Change α} {cs : List (Change α)} (h : Separated (c :: cs)) :
    ∀ d ∈ cs, Before c d :=
  (List.pairwise_cons.mp h.1).1

theorem Separated.before_all {a c : Change α} {cs : List (Change α)} (h : Separated (c :: cs))
    (ha : Before a c) : ∀ d ∈ c :: cs, Before a d := by
  intro d hd
  rcases List.mem_cons.mp hd with rfl | hd
  · exact ha
  · exact ha.trans (h.2 c (by simp)) (h.head_before d hd)

theorem Separated.cons {c : Change α} {cs : List (Change α)} (hc : c.start ≤ c.stop)
    (hb : ∀ d ∈ cs, Before c d) (h : Separated cs) : Separated (c :: cs) :=
  ⟨List.pairwise_cons.mpr ⟨hb, h.1⟩, fun d hd => by
    rcases List.mem_cons.mp hd with rfl | hd
    · exact hc
    · exact h.2 d hd⟩

theorem Separated.no_clash {cs : List (Change α)} (h : Separated cs) {a b : Change α}
    (ha : a ∈ cs) (hb : b ∈ cs) : ¬ Clash a b := by
  induction cs with
  | nil => simp at ha
  | cons c cs ih =>
    rintro ⟨hne, hab, hba⟩
    rcases List.mem_cons.mp ha with rfl | ha' <;> rcases List.mem_cons.mp hb with rfl | hb'
    · exact hne rfl
    · exact hab (h.head_before b hb')
    · exact hba (h.head_before a ha')
    · exact ih h.tail ha' hb' ⟨hne, hab, hba⟩

section
variable [DecidableEq α]

theorem merge_nil_left (ts : List (Change α)) : merge [] ts = some ts := by
  simp [merge]

theorem merge_nil_right (os : List (Change α)) : merge os [] = some os := by
  cases os <;> simp [merge]

theorem merge_self (cs : List (Change α)) : merge cs cs = some cs := by
  induction cs with
  | nil => simp [merge]
  | cons c cs ih => simp [merge, ih]

/-- A merge holds every change of both sides and nothing else. -/
theorem mem_merge {os ts m : List (Change α)} (h : merge os ts = some m) (c : Change α) :
    c ∈ m ↔ c ∈ os ∨ c ∈ ts := by
  fun_induction merge os ts generalizing m with
  | case1 ts => simp_all
  | case2 os => simp_all
  | case3 os o ts ih =>
    obtain ⟨r, hr, rfl⟩ := Option.map_eq_some_iff.mp h
    simp only [List.mem_cons, ih hr]
    grind
  | case4 o os t ts _ _ ih =>
    obtain ⟨r, hr, rfl⟩ := Option.map_eq_some_iff.mp h
    simp only [List.mem_cons, ih hr]
    grind
  | case5 o os t ts _ _ _ ih =>
    obtain ⟨r, hr, rfl⟩ := Option.map_eq_some_iff.mp h
    simp only [List.mem_cons, ih hr]
    grind
  | case6 => simp at h

/-- The merged changes are again the changes of one edit, so they apply without overlapping. -/
theorem merge_separated {os ts m : List (Change α)} (ho : Separated os) (ht : Separated ts)
    (h : merge os ts = some m) : Separated m := by
  fun_induction merge os ts generalizing m with
  | case1 ts => simp_all
  | case2 os => simp_all
  | case3 os o ts ih =>
    obtain ⟨r, hr, rfl⟩ := Option.map_eq_some_iff.mp h
    refine (ih ho.tail ht.tail hr).cons (ho.2 o (by simp)) fun d hd => ?_
    rcases (mem_merge hr d).mp hd with hd | hd
    · exact ho.head_before d hd
    · exact ht.head_before d hd
  | case4 o os t ts _ hb ih =>
    obtain ⟨r, hr, rfl⟩ := Option.map_eq_some_iff.mp h
    refine (ih ho.tail ht hr).cons (ho.2 o (by simp)) fun d hd => ?_
    rcases (mem_merge hr d).mp hd with hd | hd
    · exact ho.head_before d hd
    · exact ht.before_all hb d hd
  | case5 o os t ts _ _ hb ih =>
    obtain ⟨r, hr, rfl⟩ := Option.map_eq_some_iff.mp h
    refine (ih ho ht.tail hr).cons (ht.2 t (by simp)) fun d hd => ?_
    rcases (mem_merge hr d).mp hd with hd | hd
    · exact ho.before_all hb d hd
    · exact ht.head_before d hd
  | case6 => simp at h

theorem clash_of_merge_none {os ts : List (Change α)} (h : merge os ts = none) :
    ∃ o ∈ os, ∃ t ∈ ts, Clash o t := by
  fun_induction merge os ts with
  | case1 => simp at h
  | case2 => simp at h
  | case3 os o ts ih =>
    obtain ⟨a, ha, b, hb, hc⟩ := ih (Option.map_eq_none_iff.mp h)
    exact ⟨a, List.mem_cons_of_mem _ ha, b, List.mem_cons_of_mem _ hb, hc⟩
  | case4 o os t ts _ _ ih =>
    obtain ⟨a, ha, b, hb, hc⟩ := ih (Option.map_eq_none_iff.mp h)
    exact ⟨a, List.mem_cons_of_mem _ ha, b, hb, hc⟩
  | case5 o os t ts _ _ _ ih =>
    obtain ⟨a, ha, b, hb, hc⟩ := ih (Option.map_eq_none_iff.mp h)
    exact ⟨a, ha, b, List.mem_cons_of_mem _ hb, hc⟩
  | case6 o os t ts h₁ h₂ h₃ => exact ⟨o, by simp, t, by simp, h₁, h₂, h₃⟩

/-- A merge is refused exactly when some change of one side clashes with one of the other. -/
theorem merge_eq_none_iff {os ts : List (Change α)} (ho : Separated os) (ht : Separated ts) :
    merge os ts = none ↔ ∃ o ∈ os, ∃ t ∈ ts, Clash o t := by
  refine ⟨clash_of_merge_none, fun ⟨a, ha, b, hb, hc⟩ => ?_⟩
  cases h : merge os ts with
  | none => rfl
  | some m =>
    exact absurd hc ((merge_separated ho ht h).no_clash
      ((mem_merge h a).mpr (.inl ha)) ((mem_merge h b).mpr (.inr hb)))

/-- The result does not depend on which side is saved first. -/
theorem merge_comm {os ts : List (Change α)} (ho : Separated os) (ht : Separated ts) :
    merge os ts = merge ts os := by
  fun_induction merge os ts with
  | case1 ts => exact (merge_nil_right ts).symm
  | case2 os => exact (merge_nil_left os).symm
  | case3 os o ts ih => simp [merge, ih ho.tail ht.tail]
  | case4 o os t ts hne hb ih =>
    have hnb := hb.asymm (ho.2 o (by simp)) (ht.2 t (by simp))
    simp [merge, Ne.symm hne, hb, hnb, ih ho.tail ht]
  | case5 o os t ts hne hnb hb ih =>
    simp [merge, Ne.symm hne, hb, ih ho ht.tail]
  | case6 o os t ts hne h₁ h₂ => simp [merge, Ne.symm hne, h₁, h₂]

end

/-- Applying changes writes the text of each one, followed by what comes after it in the base. -/
theorem applyFrom_mem (base : List α) (copied : Nat) (cs : List (Change α)) (c : Change α)
    (h : c ∈ cs) : ∃ before rest, applyFrom base copied cs =
      before ++ c.text ++ applyFrom base c.stop rest := by
  induction cs generalizing copied with
  | nil => simp at h
  | cons d ds ih =>
    rcases List.mem_cons.mp h with rfl | h
    · exact ⟨_, ds, rfl⟩
    · obtain ⟨before, rest, hr⟩ := ih d.stop h
      exact ⟨(base.drop copied).take (d.start - copied) ++ d.text ++ before, rest, by
        simp [applyFrom, hr]⟩

/-- The text each side wrote is in the merged note. -/
theorem merged_text_mem [DecidableEq α] (base : List α) {os ts m : List (Change α)}
    (h : merge os ts = some m) (c : Change α) (hc : c ∈ os ∨ c ∈ ts) :
    c.text <:+: apply base m := by
  obtain ⟨before, rest, hr⟩ := applyFrom_mem base 0 m c ((mem_merge h c).mpr hc)
  exact ⟨before, applyFrom base c.stop rest, hr.symm⟩

end TansuFormal.Merge
