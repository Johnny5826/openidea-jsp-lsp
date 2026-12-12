<%@ page language="java" pageEncoding="UTF-8"%>
<%@ taglib prefix="c" uri="http://java.sun.com/jsp/jstl/core"%>
<html>
<body>
<p>${account.name}</p>
<c:forEach items="${items}" var="item">${item.id}</c:forEach>
<script src="app.js"></script>
<script>calculateTotal();</script>
</body>
</html>
