let database;

function result(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function openStore() {
  const request = indexedDB.open("shot-studio", 1);
  request.onupgradeneeded = () => {
    request.result.createObjectStore("project");
    request.result.createObjectStore("media");
  };
  database = await result(request);
}

export function readProject() {
  return result(database.transaction("project").objectStore("project").get("workspace"));
}

export function readMedia(kind, id) {
  return result(database.transaction("media").objectStore("media").get(`${kind}/${id}`));
}

export function commit(project, files = [], removals = []) {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(["project", "media"], "readwrite", { durability: "strict" });
    const projects = transaction.objectStore("project");
    const media = transaction.objectStore("media");
    const reading = projects.get("workspace");
    let conflict = false;
    reading.onsuccess = () => {
      if ((reading.result?.revision || 0) !== (project.revision || 0)) {
        conflict = true;
        transaction.abort();
        return;
      }
      projects.put({ ...project, revision: (project.revision || 0) + 1 }, "workspace");
      for (const [kind, id, blob] of files) media.put(blob, `${kind}/${id}`);
      for (const [kind, id] of removals) media.delete(`${kind}/${id}`);
    };
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(new Error(conflict
      ? "项目已在另一个标签页修改，请刷新后继续。"
      : "浏览器无法保存数据，请检查可用存储空间。"));
  });
}
