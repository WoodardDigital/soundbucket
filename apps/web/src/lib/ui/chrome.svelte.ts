/**
 * What a page hands to the Classic top bar. /music registers its Overview / Artists / Songs
 * choice here so the bar can show it as uppercase tabs in its second row (Library.dc.html).
 */
export interface BarTab {
  id: string;
  label: string;
  href: string;
  active: boolean;
}

class Chrome {
  tabs = $state<BarTab[]>([]);
  tabsLabel = $state("Sections");
}

export const chrome = new Chrome();
