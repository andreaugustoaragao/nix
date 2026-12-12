# faragao.net topology (docs/01-topology-and-vlans.md, 2026-12-11)
tamatoa is the Brocade ICX6450-48 L3 core. It routes between VLANs. Its default route goes over transit VLAN 100 to chief-tui-opn (OPNsense, 192.168.100.2). SWITCH 192.168.100.1 must remain non-upstream in OPNsense.
Quantum Fiber NID enters tamatoa port 1/1/2 tagged VLAN 201. The WAN handoff to OPNsense leaves 1/1/5 untagged. VLAN 201 has no switch SVI. OPNsense LAN uses 1/2/3. EdgeRouter chief-tui is cold standby, WAN port 1/1/4 disabled.
Ruckus Wi-Fi APs use 1/1/13 and 1/1/14. Workstation is on 1/2/1, VLAN 10. Server links use 1/1/46-48. VLAN 40 hosts maui 192.168.40.3, teka 192.168.40.4 and tala 192.168.40.10.
VLANs 10 work, 20 home, 30 iot_guest, 40 servers, 50 management, 70 guest and 100 transit use 192.168.<VLAN>.0/24. WireGuard 192.168.60.0/24 is routed on OPNsense, not a VLAN.
# Runbooks and service inventory (documented configuration, verify live)
docs/02-dns-and-dhcp.md — For DNS or DHCP trouble check the affected client's lease, gateway and resolver before assuming WAN loss. OPNsense Dnsmasq serves DHCP. EdgeRouter DHCP is disabled. Servers use static addresses.
docs/05-opnsense-chief-tui-opn.md — For WAN reachability check the default route, transit and WAN interface counters. A WAN traffic rate is not proof of end-to-end connectivity.
docs/06-maui-dns-and-services.md — maui hosts Matrix Continuwuity, Grafana, Prometheus, Alertmanager, Samba and Vaultwarden. An unavailable exporter alone does not prove its host failed.
docs/08-ruckus-unleashed-wifi.md — Compare the basement and second-floor APs with wired reachability and tamatoa link events before attributing wireless loss to the ISP.
docs/11-fleet-observability.md — tala hosts Loki and netwatch. Compare timestamps from Prometheus, Alertmanager and Loki. Missing log ingestion limits conclusions from empty searches.
docs/14-grafana-dashboards-and-matrix-ops.md — Console commands !status, !alerts, !check, !logs, !switch, !storage, !certs and !versions are read-only. Email alerts are independent of Matrix. Changes matches include tamatoa, OPNsense, teka and NixOS upgrades.
