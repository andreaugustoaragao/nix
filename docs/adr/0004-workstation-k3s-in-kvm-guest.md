# Run development Kubernetes in an unprivileged KVM Guest instead of host K3s

Development Kubernetes on `workstation` runs inside an unprivileged QEMU/KVM Kubernetes Guest (`workstation-k8s-vm`) on an isolated TAP subnet (`172.30.75.0/30`) with separate root and data disks, and host-level K3s is permanently retired. Isolating the cluster keeps privileged container/CNI networking and etcd state off the desktop host and prevents host rebuilds from disrupting cluster disks.

## Consequences

- Ordinary `workstation` rebuilds preserve the running Kubernetes Guest and its disks; updating the guest NixOS image is a separate explicit operation.
- Host CNI interfaces and rootful Docker are prohibited on `workstation` (`workstation-security` checks enforce their absence).
